import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parsePipelineArgs } from '../cli/commands/renovate-pipeline';
import { GITHUB_COM_TOKEN_CREDENTIAL, JENKINS_TOKEN_CREDENTIAL, RUCKUS_PACKAGE_SPEC, generateJenkinsfile } from '../core/automate';
import { BranchInfo, CommitStatus, ProviderClient, PullRequestInfo, createProviderClient } from '../core/providers/client';
import { RENOVATE_PACKAGE } from '../core/renovate';
import { artifactUrl, botEmailFrom, parseRepoUrl, resolvePipelineContext } from '../core/renovate/pipeline/context';
import { postPendingStatuses, reusableValidation, runGateStep, validateCandidates } from '../core/renovate/pipeline/gate';
import { publishResults } from '../core/renovate/pipeline/publish';
import { RepoWorkspace, cloneUrl, gitAuthEnv, remoteBranchExists, safeName } from '../core/renovate/pipeline/workspace';
import { RUCKUS_STATUS_CONTEXTS, openPrsForEditedBranches } from '../core/renovate/edited-branches';
import { prLimitFrom } from '../core/renovate/pipeline/context';
import { MAX_COMMENT_LENGTH, REPORT_MARKER, renderCandidateReport } from '../core/renovate/reporting/markdown-renderer';
import { BaselineCheck, baselineExplainsFailure, decideCandidate, getsNoPullRequest } from '../core/renovate/reporting/status-policy';
import { BaselineValidator, checkBaseline } from '../core/renovate/pipeline/baseline';
import { compareTrivyReports, cveError } from '../core/renovate/security/cve-delta';
import { trivyScanArgs } from '../core/renovate/security/trivy';
import { hasRealScript, sanitizedEnv, stepLabel, validationSteps } from '../core/renovate/validation/run-validation';
import { updateBranchSteps, bestFix, buildEvidencePack, extractErrorLines, needsRemediation, pathTo, renderRemediationReport, reproduceCommands, vulnerabilityFix } from '../core/renovate/remediation/evidence-pack';
import { parseNpmLock } from '../core/renovate/impact/lockfile';
import { DASHBOARD_MARKER, mergeDashboardRows, parseDashboardRows, renderDashboardComment } from '../core/renovate/reporting/markdown-renderer';
import { Finding } from '../core/renovate/security/cve-delta';

const SETTINGS = { cron: '59 23 * * *', branchLimit: 10, prHourlyLimit: 2 };

function renovateConfig(file: string): Record<string, unknown> {
    const line = file.split('\n').find(l => l.includes('RENOVATE_CONFIG ='))!;
    return JSON.parse(line.slice(line.indexOf("'") + 1, line.lastIndexOf("'")));
}

describe('gated Jenkinsfile', () => {
    it('runs Renovate twice around the Ruckus check, with status-gated PRs', () => {
        const file = generateJenkinsfile('gitlab', 'group/project', 'gitlab.company.example', 'dev', SETTINGS);
        const stages = [...file.matchAll(/stage\('([^']+)'\)/g)].map(m => m[1]);
        expect(stages).toEqual(['Prepare', 'Renovate: update branches', 'Ruckus: dependency impact', 'Ruckus: vulnerabilities', 'Ruckus: install, test, build', 'Ruckus: decide and post statuses', 'Renovate: open PRs', 'Ruckus: publish']);
        // One gate per stage; only the first picks the branches (RECHECK_BRANCH), every one honours DRY_RUN
        const steps = [...file.matchAll(/renovate validate --step (\w+) ([^\n']*)/g)].map(m => [m[1], m[2]!.trim()]);
        expect(steps.map(s => s[0])).toEqual(['impact', 'cve', 'application', 'decide']);
        expect(steps.every(s => s[1]!.includes('DRY_RUN'))).toBe(true);
        expect(steps.filter(s => s[1]!.includes('RECHECK_BRANCH')).map(s => s[0])).toEqual(['impact']);
        expect(file.match(new RegExp(`npx --yes ${RENOVATE_PACKAGE.replace(/\./g, '\\.')} group/project`, 'g'))).toHaveLength(2);
        expect(renovateConfig(file)).toMatchObject({ prCreation: 'status-success', automerge: false, dependencyDashboard: { enabled: true } });
        expect(file).toContain(`credentials('${JENKINS_TOKEN_CREDENTIAL}')`);
        expect(file).toContain(`RUCKUS_PACKAGE = '${RUCKUS_PACKAGE_SPEC}'`);
        expect(file).toContain("RUCKUS_REPO_URL = 'https://gitlab.company.example/group/project'");
        expect(file).toContain("RUCKUS_BASE_BRANCH = 'dev'");
        expect(file).toContain("booleanParam(name: 'DRY_RUN', defaultValue: false");
        expect(file).toContain('RENOVATE_DRY_RUN=full');
        expect(file).toContain("archiveArtifacts artifacts: 'ruckus-reports/**'");
        expect(file).toContain("string(name: 'RECHECK_BRANCH', defaultValue: ''");
        expect(file).toContain('when { expression { !params.RECHECK_BRANCH?.trim() } }');
        expect(file).toContain('${RECHECK_BRANCH:+--branch "$RECHECK_BRANCH"}');
        expect(file).toContain("cron('TZ=Asia/Jakarta\\n59 23 * * *')");
        // Only sh steps, no bat / powershell, like v1
        expect(file).not.toMatch(/\b(bat|powershell|pwsh)\s*['(]/);
    });

    it('uses the optional github.com token for GitLab, Gitea and GitHub Enterprise, not for github.com', () => {
        for (const [provider, host] of [['gitlab', 'gitlab.com'], ['gitea', 'git.example.com'], ['github', 'github.company.example']] as const) {
            const file = generateJenkinsfile(provider, 'group/project', host, 'dev', SETTINGS);
            expect(file).toContain(`credentialsId: '${GITHUB_COM_TOKEN_CREDENTIAL}', variable: 'RENOVATE_GITHUB_COM_TOKEN'`);
            expect(file).toContain("env.HAS_GITHUB_COM_TOKEN = 'false'");
        }
        const github = generateJenkinsfile('github', 'owner/repo', 'github.com', 'dev', SETTINGS);
        expect(github).not.toContain(GITHUB_COM_TOKEN_CREDENTIAL);
        expect(github).not.toContain('withGithubComToken');
    });

    it('rejects repository paths that could break out of the shell command', () => {
        expect(() => generateJenkinsfile('github', "owner/repo'; rm -rf /", 'github.com', 'dev', SETTINGS)).toThrow();
    });
});

describe('pipeline arguments and context', () => {
    it('parses options', () => {
        const args = parsePipelineArgs(['--dry-run', '--branch', 'renovate/a', '--branch', 'renovate/b', '--base', 'dev', '--timeout', '15', '--no-registry']);
        expect(args).toMatchObject({ dryRun: true, branches: ['renovate/a', 'renovate/b'], base: 'dev', timeoutMinutes: 15, registry: false, releaseNotes: true });
        expect(() => parsePipelineArgs(['--nope'])).toThrow(/Unknown option/);
        expect(parsePipelineArgs(['--step', 'cve']).step).toBe('cve');
        expect(() => parsePipelineArgs(['--step', 'build'])).toThrow(/--step must be one of: impact, cve, application, decide/);
        expect(() => parsePipelineArgs(['--base'])).toThrow(/needs a value/);
        expect(() => parsePipelineArgs(['--timeout', 'x'])).toThrow(/minutes/);
        expect(parsePipelineArgs(['--branch', ' renovate/@types/node-22.x ']).branches).toEqual(['renovate/@types/node-22.x']);
        for (const bad of ['main', 'renovate/a; rm -rf /', 'renovate/../x']) expect(() => parsePipelineArgs(['--branch', bad])).toThrow(/Renovate branch/);
    });

    it('reads the Jenkins environment', () => {
        const context = resolvePipelineContext({}, {
            RENOVATE_PLATFORM: 'gitlab',
            RUCKUS_REPO_URL: 'https://gitlab.company.example/group/sub/project.git',
            RUCKUS_BASE_BRANCH: 'develop',
            RENOVATE_TOKEN: 'secret',
            RENOVATE_CONFIG: JSON.stringify({ gitAuthor: 'Bot <Bot@Example.com>' }),
            BUILD_URL: 'https://jenkins.example/job/renovate/12/'
        }, '/work');
        expect(context).toMatchObject({ provider: 'gitlab', host: 'gitlab.company.example', repo: 'group/sub/project', baseBranch: 'develop', token: 'secret', botEmail: 'bot@example.com' });
        expect(artifactUrl(context, 'renovate-a/report.md')).toBe('https://jenkins.example/job/renovate/12/artifact/ruckus-reports/renovate-a/report.md');
    });

    it('parses repository URLs and the bot identity', () => {
        expect(parseRepoUrl('https://github.com/owner/repo/')).toEqual({ host: 'github.com', repo: 'owner/repo' });
        expect(() => parseRepoUrl('https://github.com/owner')).toThrow();
        expect(botEmailFrom({})).toBe('renovate-bot@ruckus.local');
        expect(botEmailFrom({ RENOVATE_CONFIG: 'not json' }, 'Me <me@x.io>')).toBe('me@x.io');
    });
});

describe('workspace helpers', () => {
    it('never puts the token in the URL', () => {
        expect(cloneUrl('https://gitlab.example.com/group/project')).toBe('https://gitlab.example.com/group/project.git');
        expect(() => cloneUrl('https://user:pw@gitlab.example.com/group/project')).toThrow(/credentials/);
        const env = gitAuthEnv('github', 'abc');
        expect(env.GIT_CONFIG_KEY_0).toBe('http.extraHeader');
        expect(Buffer.from(env.GIT_CONFIG_VALUE_0!.replace('Authorization: Basic ', ''), 'base64').toString()).toBe('x-access-token:abc');
        expect(safeName('renovate/@types/node-22.x')).toBe('renovate-types-node-22.x');
    });
});

describe('application validation steps', () => {
    it('runs install, then test and build only when they exist', () => {
        expect(validationSteps('npm', { scripts: { test: 'vitest run', build: 'tsc' } }).map(s => s.command)).toEqual(['npm ci --no-audit --no-fund', 'npm run test', 'npm run build']);
        expect(validationSteps('npm', { scripts: { test: 'echo "Error: no test specified" && exit 1' } }).map(s => s.name)).toEqual(['install']);
        expect(validationSteps('yarn', { scripts: { build: 'vite build' } }, 'npx --yes yarn@1.22.22').map(s => s.command)).toEqual(['npx --yes yarn@1.22.22 install --frozen-lockfile --non-interactive', 'npx --yes yarn@1.22.22 run build']);
        expect(hasRealScript({ scripts: { build: '  ' } }, 'build')).toBe(false);
        expect(stepLabel('npx --yes yarn@1.22.22 install --frozen-lockfile --non-interactive')).toBe('yarn install');
        expect(stepLabel('npm ci --no-audit --no-fund')).toBe('npm ci');
    });

    it('removes secrets from the environment of project scripts', () => {
        const env = sanitizedEnv({ PATH: '/bin', RENOVATE_TOKEN: 'x', GITHUB_TOKEN: 'x', NPM_TOKEN: 'x', GIT_CONFIG_VALUE_0: 'x', DB_PASSWORD: 'x', AWS_SECRET_ACCESS_KEY: 'x', RUCKUS_REPO_URL: 'x', HOME: '/home' });
        expect(Object.keys(env).sort()).toEqual(['CI', 'HOME', 'PATH', 'npm_config_audit', 'npm_config_fund', 'npm_config_update_notifier']);
    });

    it('reuses only a passed validation of the same commit', () => {
        expect(reusableValidation('Passed: npm ci, npm run test')).toEqual(['npm ci', 'npm run test']);
        expect(reusableValidation('Failed at npm run build')).toBeNull();
        expect(reusableValidation('Passed: npm ci (checked locally)')).toBeNull();
        expect(reusableValidation('Passed: npm ci (checked locally)', true)).toEqual(['npm ci']);
    });

    it('scans development dependencies and reuses the database', () => {
        const args = trivyScanArgs({ directory: 'd', outputFile: 'o.json', skipDbUpdate: true });
        expect(args).toContain('--include-dev-deps');
        expect(args).toContain('--skip-db-update');
    });
});

describe('candidate report', () => {
    const cve = compareTrivyReports({ Results: [] }, { Results: [] });
    it('explains a blocked candidate and stays within the comment limit', () => {
        const validation = { status: 'failed' as const, ran: ['npm ci', 'npm run build'], failedStep: 'npm run build' };
        const decision = decideCandidate({ statuses: ['NOT_OBSERVED'], majorUpdate: false }, cve, validation);
        const text = renderCandidateReport({ branch: 'renovate/a', sha: 'abcdef1234', decision, impact: null, impactError: 'x', cve, validation, validationReused: false, validationLogTail: 'x'.repeat(100_000), dryRun: false });
        expect(text.startsWith(REPORT_MARKER)).toBe(true);
        expect(text).toContain('Blocked');
        expect(text).toContain('push a commit to this branch');
        expect(text.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
    });

    it('marks a tool failure as retryable, not blocked', () => {
        const validation = { status: 'passed' as const, ran: ['npm ci'] };
        const decision = decideCandidate({ statuses: ['NOT_OBSERVED'], majorUpdate: false }, cveError('Trivy is not installed'), validation);
        expect(decision.decision).toBe('UNKNOWN');
        const text = renderCandidateReport({ branch: 'renovate/a', sha: 'abcdef1234', decision, impact: null, cve: cveError('Trivy is not installed'), validation, validationReused: true, dryRun: true });
        expect(text).toContain('A check could not run');
        expect(text).toContain('result reused');
    });
});

const finding = (over: Partial<Finding>): Finding => ({ id: 'CVE-1', package: 'esbuild', target: 'package-lock.json', severity: 'HIGH', installedVersion: '0.18.0', fixedVersion: '0.25.0', status: 'fixed', title: 't', ...over });

describe('manual remediation', () => {
    it('keeps the error lines of a failed build', () => {
        const log = [
            '$ npm run build', '> tsc && vite build',
            "src/Toolbar.tsx(3,9): error TS2305: Module '\"lucide-react\"' has no exported member 'ArchiveRestore'.",
            "src/Toolbar.tsx(3,9): error TS2305: Module '\"lucide-react\"' has no exported member 'ArchiveRestore'.",
            '    at Object.<anonymous> (node_modules/typescript/lib/tsc.js:10:1)',
            'npm WARN deprecated x', 'built in 2s', '[exit code 2]'
        ].join('\n');
        expect(extractErrorLines(log)).toEqual(["src/Toolbar.tsx(3,9): error TS2305: Module '\"lucide-react\"' has no exported member 'ArchiveRestore'."]);
    });

    it('says which direct dependency pulls a vulnerable package in, and how to fix it', () => {
        const graph = parseNpmLock({ dependencies: { vite: '^4.0.0' } }, JSON.stringify({ lockfileVersion: 3, packages: {
            '': { dependencies: { vite: '^4.0.0' } },
            'node_modules/vite': { version: '4.5.0', dependencies: { esbuild: '^0.18.0' } },
            'node_modules/esbuild': { version: '0.18.0' }
        } }));
        expect(pathTo(graph, 'esbuild')).toEqual(['vite', 'esbuild']);
        expect(vulnerabilityFix(finding({}), ['vite', 'esbuild'], 'npm').suggestion).toMatch(/through vite → esbuild.*"overrides"/);
        expect(vulnerabilityFix(finding({}), ['vite', 'esbuild'], 'yarn').suggestion).toMatch(/"resolutions".*yarn install/);
        expect(vulnerabilityFix(finding({ package: 'minimist' }), ['minimist'], 'npm').suggestion).toContain('npm install minimist@0.25.0');
        expect(bestFix('1.2.5', ['1.2.6', '0.2.4'])).toBe('1.2.6');
        expect(bestFix('0.2.1', ['1.2.6', '0.2.4'])).toBe('0.2.4');
        expect(bestFix('2.0.0', ['1.2.6', '3.1.0'])).toBe('3.1.0');
        expect(vulnerabilityFix(finding({ package: 'minimist', installedVersion: '1.2.5', fixedVersion: '1.2.6, 0.2.4' }), ['minimist'], 'npm').suggestion).toBe('Update minimist to 1.2.6 or newer: `npm install minimist@1.2.6`.');
        expect(vulnerabilityFix(finding({ fixedVersion: '' }), ['vite', 'esbuild'], 'npm')).toMatchObject({ fixedVersion: null, suggestion: expect.stringMatching(/No fixed version.*\(vite\)/) });
    });

    it('writes a fix guide for a blocked update', () => {
        const cve = compareTrivyReports({ Results: [] }, { Results: [{ Target: 'package-lock.json', Vulnerabilities: [{ VulnerabilityID: 'CVE-2021-44906', PkgName: 'minimist', InstalledVersion: '1.2.5', FixedVersion: '1.2.6', Severity: 'CRITICAL', Title: 'Prototype pollution' }] }] });
        const validation = { status: 'failed' as const, ran: ['npm ci', 'npm run test'], failedStep: 'npm run test' };
        const decision = decideCandidate({ statuses: ['NOT_OBSERVED'], majorUpdate: false }, cve, validation);
        expect(needsRemediation(decision)).toBe(true);
        const pack = buildEvidencePack({ branch: 'renovate/x', sha: 'abc', baselineSha: 'def', decision, impact: null, cve, validation, validationLog: 'FAIL src/a.test.ts\nError: expected 1 to be 2', candidateGraph: null });
        expect(pack).toMatchObject({ action: 'fix', vulnerabilities: [{ id: 'CVE-2021-44906', fixedVersion: '1.2.6' }], validation: { failedStep: 'npm run test', errorLines: ['FAIL src/a.test.ts', 'Error: expected 1 to be 2'] } });
        expect(pack.constraints.allowManualLockfileEdit).toBe(false);
        const guide = renderRemediationReport(pack, { jobUrl: 'https://jenkins.example/job/renovate/' });
        expect(guide).toContain('### 1. Remove the new vulnerabilities');
        expect(guide).toContain('### 2. Make `npm run test` pass');
        expect(guide).toContain('git checkout renovate/x');
        expect(guide).toContain('git push origin renovate/x');
        expect(guide).toContain('[Build with Parameters](https://jenkins.example/job/renovate/build)');
        expect(reproduceCommands('renovate/x', 'yarn', { status: 'passed', ran: ['yarn install', 'yarn run build'] })).toEqual(['git fetch origin', 'git checkout renovate/x', 'git pull', 'yarn install --frozen-lockfile', 'yarn run build']);
    });

    it('tells the reader to retry when a check could not run', () => {
        const validation = { status: 'passed' as const, ran: ['npm ci'] };
        const decision = decideCandidate({ statuses: ['NOT_OBSERVED'], majorUpdate: false }, cveError('Trivy is not installed'), validation);
        const pack = buildEvidencePack({ branch: 'renovate/x', sha: 'abc', baselineSha: 'def', decision, impact: null, cve: cveError('Trivy is not installed'), validation, validationLog: '', candidateGraph: null });
        expect(pack.action).toBe('retry');
        expect(renderRemediationReport(pack)).toContain('Nothing has to change on this branch');
        expect(needsRemediation(decideCandidate({ statuses: ['POTENTIAL_IMPACT'], majorUpdate: true }, compareTrivyReports({ Results: [] }, { Results: [] }), validation))).toBe(false);
    });

    it('lists updates without a PR on the Dependency Dashboard', () => {
        const text = renderDashboardComment([{ branch: 'renovate/x', decision: 'BLOCKED', retry: false, reasons: ['1 new HIGH/CRITICAL vulnerability(ies).'], reportUrl: 'https://j/artifact/r.md' }], { checkedAt: '2026-12-10 08:00 UTC' });
        expect(text.startsWith(DASHBOARD_MARKER)).toBe(true);
        expect(text).toContain('| `renovate/x` | ⛔ blocked | 1 new HIGH/CRITICAL vulnerability(ies). | [how to fix](https://j/artifact/r.md) |');
        expect(renderDashboardComment([], { checkedAt: 'now' })).toContain('No update is blocked');
        const rows = parseDashboardRows(text);
        expect(rows).toHaveLength(1);
        const merged = mergeDashboardRows([...rows, { ...rows[0]!, branch: 'renovate/gone' }, { ...rows[0]!, branch: 'renovate/other' }], [], new Set(['renovate/x']), new Set(['renovate/x', 'renovate/other']));
        expect(merged.map(r => r.branch)).toEqual(['renovate/other']);
        expect(parseDashboardRows('<!-- ruckus-dashboard-data:@@ -->')).toEqual([]);
    });
});

describe('baseline validation', () => {
    const clean = compareTrivyReports({ Results: [] }, { Results: [] });
    const impact = { statuses: ['NOT_OBSERVED' as const], majorUpdate: false };
    const failedAt = (step: 'install' | 'test' | 'build', baseline?: BaselineCheck) =>
        ({ status: 'failed' as const, ran: ['npm ci'], failedStep: `npm run ${step}`, failedStepName: step, ...(baseline ? { baseline } : {}) });

    it('separates failures the development branch shares from failures the update causes', () => {
        const brokenBase = { sha: 'base000', result: 'failed', failedStep: 'npm run test', failedStepName: 'test' } as const;
        expect(baselineExplainsFailure(failedAt('test', brokenBase))).toBe(true);
        expect(baselineExplainsFailure(failedAt('build', brokenBase))).toBe(true);
        // The candidate fails earlier than its base: the update broke something
        expect(baselineExplainsFailure(failedAt('install', brokenBase))).toBe(false);
        expect(baselineExplainsFailure(failedAt('test', { sha: 'b', result: 'passed' }))).toBe(false);
        expect(baselineExplainsFailure(failedAt('test'))).toBe(false);

        const devBroken = decideCandidate(impact, clean, failedAt('test', brokenBase));
        expect(devBroken).toMatchObject({ decision: 'UNKNOWN', unknownReason: 'baseline-failure', baselineProblem: 'dev-broken', labels: [] });
        expect(devBroken.statuses.find(st => st.context === 'ruckus/application')).toMatchObject({ state: 'failure', description: 'Dev branch also fails at npm run test; fix dev first' });
        expect(getsNoPullRequest(devBroken)).toBe(true);

        const stale = decideCandidate(impact, clean, failedAt('test', { ...brokenBase, head: { sha: 'head000', result: 'passed' } }));
        expect(stale).toMatchObject({ unknownReason: 'baseline-failure', baselineProblem: 'stale' });
        expect(stale.reasons[0]).toContain('fixed since (head000 passes)');

        const own = decideCandidate(impact, clean, failedAt('install', brokenBase));
        expect(own.decision).toBe('BLOCKED');
        expect(own.reasons[0]).toContain("the development branch fails later, at 'npm run test'");

        // A new CVE still blocks, whatever the development branch does
        const cve = compareTrivyReports({ Results: [] }, { Results: [{ Target: 'package-lock.json', Vulnerabilities: [{ VulnerabilityID: 'CVE-9', PkgName: 'x', InstalledVersion: '1.0.0', FixedVersion: '1.0.1', Severity: 'HIGH' }] }] });
        expect(decideCandidate(impact, cve, failedAt('test', brokenBase)).decision).toBe('BLOCKED');
    });

    it('checks a commit once and remembers it across runs', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-baseline-'));
        try {
            const runs: string[] = [];
            const run = async (sha: string) => { runs.push(sha); return sha === 'good' ? { result: 'passed' as const } : sha === 'flaky' ? { result: 'error' as const, error: 'no network' } : { result: 'failed' as const, failedStep: 'npm run test', failedStepName: 'test' as const }; };
            const make = () => new BaselineValidator({ workspace: null as never, cacheFile: path.join(dir, 'cache.json'), logDir: path.join(dir, 'logs'), run });
            const first = make();
            await first.check('bad');
            await first.check('bad');
            await first.check('flaky');
            await first.check('flaky');
            expect(runs).toEqual(['bad', 'flaky', 'flaky']);
            // A new run (new process) reuses the saved result
            expect((await make().check('bad')).result).toBe('failed');
            expect(runs).toHaveLength(3);

            // The current head is only checked when the base fails and differs
            expect((await checkBaseline(make(), 'good', 'head')).head).toBeUndefined();
            expect((await checkBaseline(make(), 'bad', 'bad')).head).toBeUndefined();
            expect((await checkBaseline(make(), 'bad', 'good')).head).toEqual({ sha: 'good', result: 'passed' });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('tells the developer to fix the development branch, or to update a stale branch', () => {
        const base = { sha: 'base0000', result: 'failed' as const, failedStep: 'npm run test', failedStepName: 'test' as const, errorLines: ['FAIL src/app.test.ts'] };
        const pack = (validation: ReturnType<typeof failedAt>) => buildEvidencePack({ branch: 'renovate/x', sha: 'abc', baselineSha: 'base0000', baseBranch: 'develop', decision: decideCandidate(impact, clean, validation), impact: null, cve: clean, validation, validationLog: '', candidateGraph: null });

        const devPack = pack(failedAt('test', base));
        expect(devPack.action).toBe('fix-dev');
        const devGuide = renderRemediationReport(devPack);
        expect(devGuide).toContain('## What to do: fix the development branch');
        expect(devGuide).toContain('FAIL src/app.test.ts');
        expect(devGuide).toContain('Nothing has to change on this Renovate branch.');

        const stalePack = pack(failedAt('test', { ...base, head: { sha: 'head0000', result: 'passed' } }));
        expect(stalePack.action).toBe('update-branch');
        const staleGuide = renderRemediationReport(stalePack);
        expect(staleGuide).toContain('git push origin --delete renovate/x');
        expect(staleGuide).toContain('git merge origin/develop');

        const steps = (branchState: { openPr: number | null; edited: boolean }) => updateBranchSteps({ branch: 'renovate/x', baseBranch: 'dev', branchState }).join('\n');
        expect(steps({ openPr: 5, edited: false })).toMatch(/rebase\/retry.*PR #5.*Do not delete the branch or close its PR/);
        expect(steps({ openPr: 5, edited: false })).not.toContain('--delete');
        expect(steps({ openPr: null, edited: false })).toContain('git push origin --delete renovate/x');
        expect(steps({ openPr: 5, edited: true })).toContain('git merge origin/dev');
        expect(steps({ openPr: 5, edited: true })).not.toContain('--delete');

        const dashboard = renderDashboardComment([
            { branch: 'renovate/a', decision: 'UNKNOWN', retry: false, problem: 'dev-broken', reasons: ['r'] },
            { branch: 'renovate/b', decision: 'UNKNOWN', retry: false, problem: 'stale', reasons: ['r'] }
        ], { checkedAt: 'now' });
        expect(dashboard).toContain('The development branch fails its own install, test or build.');
        expect(dashboard).toContain('🔧 development branch broken');
        expect(dashboard).toContain('🔄 branch needs updating');
    });
});

class FakeClient implements ProviderClient {
    readonly provider = 'github' as const;
    statuses = new Map<string, CommitStatus[]>();
    branches: BranchInfo[] = [];
    prs: PullRequestInfo[] = [];
    labels: Array<[number, string[]]> = [];
    comments: Array<[number, string]> = [];
    issueComments: Array<[number, string, boolean]> = [];
    dashboard: { number: number; url: string } | null = { number: 1, url: 'https://example.invalid/issues/1' };
    authors = new Map<string, string>();

    async listBranches(prefix: string) { return this.branches.filter(b => b.name.startsWith(prefix)); }
    async getCommitAuthorEmail(sha: string) { return this.authors.get(sha) ?? 'renovate-bot@ruckus.local'; }
    async getCommitStatuses(sha: string) { return this.statuses.get(sha) ?? []; }
    history: Array<{ sha: string; context: string; state: string; targetUrl?: string }> = [];
    async setCommitStatus(sha: string, status: CommitStatus & { targetUrl?: string }) {
        this.history.push({ sha, context: status.context, state: status.state, ...(status.targetUrl ? { targetUrl: status.targetUrl } : {}) });
        const list = (this.statuses.get(sha) ?? []).filter(s => s.context !== status.context);
        this.statuses.set(sha, [...list, { context: status.context, state: status.state, description: status.description }]);
    }
    async findPullRequest(head: string) { return this.prs.find(p => p.headBranch === head) ?? null; }
    async createPullRequest(input: { headBranch: string; baseBranch: string; title: string }) {
        const pr: PullRequestInfo = { number: 100 + this.prs.length, url: 'u', title: input.title, headBranch: input.headBranch, baseBranch: input.baseBranch, state: 'open' };
        this.prs.push(pr);
        return pr;
    }
    async addLabels(pr: number, labels: string[]) { this.labels.push([pr, labels]); }
    async upsertComment(n: number, _marker: string, body: string, options?: { target?: 'pr' | 'issue'; onlyUpdate?: boolean }) {
        if (options?.target === 'issue') this.issueComments.push([n, body, !!options.onlyUpdate]);
        else this.comments.push([n, body]);
    }
    async findOpenIssue() { return this.dashboard; }
    async findComment(n: number, marker: string) { return [...this.issueComments].reverse().find(c => c[0] === n && c[1].includes(marker))?.[1] ?? null; }
}

describe('provider retries', () => {
    const client = (responses: Array<number | Error>, calls: string[]) => createProviderClient({
        provider: 'github', host: 'github.com', repo: 'o/r', token: 't', retryDelay: () => 0,
        fetchImpl: (async (url: string, init: RequestInit) => {
            calls.push(`${init.method} ${url.replace('https://api.github.com', '')}`);
            const next = responses.shift() ?? 200;
            if (next instanceof Error) throw next;
            const body = next === 403 ? '{"message":"You have exceeded a secondary rate limit"}' : next === 200 || next === 201 ? '[]' : '{"message":"x"}';
            return new Response(body, { status: next });
        }) as unknown as typeof fetch
    });

    it('retries status posts and reads on transient failures', async () => {
        const calls: string[] = [];
        await client([502, new Error('socket hang up'), 201], calls).setCommitStatus('abc', { context: 'ruckus/cve-delta', state: 'success', description: 'ok' });
        expect(calls).toEqual(['POST /repos/o/r/statuses/abc', 'POST /repos/o/r/statuses/abc', 'POST /repos/o/r/statuses/abc']);

        const reads: string[] = [];
        expect(await client([403, 429, 200], reads).getCommitStatuses('abc')).toEqual([]);
        expect(reads).toHaveLength(3);
    });

    it('gives up after three retries, and never retries a 404 or creating a PR', async () => {
        const calls: string[] = [];
        await expect(client([500, 500, 500, 500, 500], calls).setCommitStatus('abc', { context: 'c', state: 'success', description: 'd' })).rejects.toThrow(/HTTP 500/);
        expect(calls).toHaveLength(4);

        const notFound: string[] = [];
        await expect(client([404], notFound).getCommitStatuses('abc')).rejects.toThrow(/HTTP 404/);
        expect(notFound).toHaveLength(1);

        const create: string[] = [];
        await expect(client([502], create).createPullRequest({ headBranch: 'renovate/x', baseBranch: 'dev', title: 't', body: 'b' })).rejects.toThrow(/HTTP 502/);
        expect(create).toHaveLength(1);
    });
});

describe('pending statuses', () => {
    it('marks the checks as running, linked to the build log, and survives a rejected post', async () => {
        const client = new FakeClient();
        const original = client.setCommitStatus.bind(client);
        client.setCommitStatus = async (sha, status) => {
            if (status.context === 'ruckus/cve-delta') throw new Error('HTTP 400 Cannot transition status via :enqueue from :pending');
            return original(sha, status);
        };
        const logs: string[] = [];
        expect(await postPendingStatuses(client, 'abc', 'https://jenkins.example/job/r/7', m => logs.push(m))).toBe(false);
        expect(client.history.map(h => `${h.context}=${h.state}`)).toEqual(['ruckus/dependency-impact=pending', 'ruckus/application=pending']);
        expect(client.history[0]!.targetUrl).toBe('https://jenkins.example/job/r/7/console');
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain('could not mark 1 check(s) as running');

        // Already pending (an interrupted run): not posted again
        const second = new FakeClient();
        await postPendingStatuses(second, 'abc', undefined, () => {}, [{ context: 'ruckus/application', state: 'pending', description: '' }]);
        expect(second.history.map(h => h.context)).toEqual(['ruckus/dependency-impact', 'ruckus/cve-delta']);
    });
});

describe('PRs for fixed branches', () => {
    it('opens at most the per-run limit', async () => {
        const client = new FakeClient();
        client.branches = ['a', 'b', 'c'].map(n => ({ name: `renovate/${n}`, sha: n }));
        for (const b of client.branches) {
            client.authors.set(b.sha, 'dev@example.com');
            for (const context of RUCKUS_STATUS_CONTEXTS) await client.setCommitStatus(b.sha, { context, state: 'success', description: 'ok' });
        }
        const outcomes = await openPrsForEditedBranches(client, { baseBranch: 'dev', branchPrefix: 'renovate/', botEmail: 'renovate-bot@ruckus.local', maxNew: 2 });
        expect(outcomes.map(o => o.action === 'skipped' ? o.reason : o.action)).toEqual(['opened', 'opened', 'limit']);
        expect(client.prs).toHaveLength(2);
    });

    it('reads the limit from the Jenkins environment', () => {
        expect(prLimitFrom({ RENOVATE_CONFIG: JSON.stringify({ prHourlyLimit: 3 }) }, () => 9)).toBe(3);
        expect(prLimitFrom({}, () => 9)).toBe(9);
    });
});

describe('validate with a broken development branch', () => {
    let root: string;
    let remote: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: remote, encoding: 'utf-8' }).trim();
    const write = (file: string, content: string) => fs.writeFileSync(path.join(remote, file), content);
    const manifest = (test: string, extra: Record<string, string> = {}) => JSON.stringify({ name: 'app', version: '1.0.0', scripts: { test, ...extra } });
    const lock = JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0' } } });
    const FAIL = 'node -e "console.error(\'Error: dev is broken\'); process.exit(1)"';
    const PASS = 'node -e "process.exit(0)"';

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-baseline-e2e-'));
        remote = path.join(root, 'remote');
        fs.mkdirSync(remote);
        git('init', '-q', '-b', 'dev');
        git('config', 'user.email', 't@example.invalid');
        git('config', 'user.name', 't');
        write('package.json', manifest(FAIL));
        write('package-lock.json', lock);
        git('add', '-A');
        git('commit', '-qm', 'broken dev');
        git('checkout', '-qb', 'renovate/same');
        write('package.json', manifest(FAIL, { build: 'node -e "1"' }));
        git('commit', '-qam', 'update that does not fix the test');
        git('checkout', '-q', 'dev');
    });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('reports a broken development branch, then a stale branch once it is fixed', async () => {
        const client = new FakeClient();
        const context = resolvePipelineContext({ provider: 'github', repoUrl: 'https://github.com/o/app', base: 'dev', work: path.join(root, 'work'), reports: path.join(root, 'reports') }, { RENOVATE_TOKEN: 't' }, root);
        const workspace = new RepoWorkspace({ root: context.workRoot, repoUrl: context.repoUrl, provider: 'github', token: 't', baseBranch: 'dev', remoteOverride: remote });
        const scanner = (o: { outputFile: string }) => { fs.writeFileSync(o.outputFile, '{"Results":[]}'); return { ok: true }; };
        const run = () => validateCandidates({ context, client, workspace, fetchManifest: null, releaseSource: null, scanner });

        const [first] = await run();
        expect(first!.decision).toMatchObject({ decision: 'UNKNOWN', unknownReason: 'baseline-failure', baselineProblem: 'dev-broken' });
        const pack = JSON.parse(fs.readFileSync(path.join(context.reportsDir, 'renovate-same', 'remediation', 'evidence-pack.json'), 'utf-8'));
        expect(pack.action).toBe('fix-dev');
        expect(pack.validation.baseline.errorLines).toContain('Error: dev is broken');
        expect(Object.keys(JSON.parse(fs.readFileSync(path.join(context.workRoot, 'baseline-cache.json'), 'utf-8')))).toHaveLength(1);

        // The development branch is fixed; the Renovate branch still starts from the broken commit
        write('package.json', manifest(PASS));
        git('commit', '-qam', 'fix dev');
        const [second] = await run();
        expect(second!.decision).toMatchObject({ unknownReason: 'baseline-failure', baselineProblem: 'stale' });
        const staleReport = fs.readFileSync(path.join(context.reportsDir, 'renovate-same', 'report.md'), 'utf-8');
        // No PR and only Renovate's commits: deleting is safe
        expect(staleReport).toContain('git push origin --delete renovate/same');
        expect(staleReport).not.toContain('git merge');
    }, 180_000);
});

describe('validate and publish against a local repository', () => {
    let root: string;
    let remote: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: remote, encoding: 'utf-8' }).trim();
    const write = (file: string, content: string) => fs.writeFileSync(path.join(remote, file), content);
    const manifest = (scripts: Record<string, string>) => JSON.stringify({ name: 'app', version: '1.0.0', scripts });
    const lock = JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0' } } });

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-pipeline-'));
        remote = path.join(root, 'remote');
        fs.mkdirSync(remote);
        git('init', '-q', '-b', 'dev');
        git('config', 'user.email', 't@example.invalid');
        git('config', 'user.name', 't');
        write('package.json', manifest({ test: 'node -e "process.exit(0)"' }));
        write('package-lock.json', lock);
        git('add', '-A');
        git('commit', '-qm', 'base');
        git('checkout', '-qb', 'renovate/good');
        write('package.json', manifest({ test: 'node -e "process.exit(0)"', build: 'node -e "1"' }));
        git('commit', '-qam', 'good');
        git('checkout', '-q', 'dev');
        git('checkout', '-qb', 'renovate/broken');
        write('package.json', manifest({ test: 'node -e "process.exit(3)"' }));
        git('commit', '-qam', 'broken');
        git('checkout', '-q', 'dev');
    });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('marks the statuses of a local check, and Jenkins does not reuse its pass', async () => {
        const client = new FakeClient();
        const scanner = (o: { outputFile: string }) => { fs.writeFileSync(o.outputFile, '{"Results":[]}'); return { ok: true }; };
        const run = async (local: boolean) => {
            const context = resolvePipelineContext({ provider: 'github', repoUrl: 'https://github.com/o/app', base: 'dev', work: path.join(root, 'work-local'), reports: path.join(root, `reports-local-${local}`), local }, { RENOVATE_TOKEN: 't' }, root);
            const workspace = new RepoWorkspace({ root: context.workRoot, repoUrl: context.repoUrl, provider: 'github', token: 't', baseBranch: 'dev', remoteOverride: remote });
            return validateCandidates({ context, client, workspace, fetchManifest: null, releaseSource: null, scanner, only: ['renovate/good'] });
        };

        const [local] = await run(true);
        const sha = local!.sha;
        expect(client.statuses.get(sha)!.map(s => s.description)).toEqual(expect.arrayContaining([expect.stringMatching(/^Passed: .* \(checked locally\)$/)]));
        expect(client.statuses.get(sha)!.every(s => s.description.endsWith(' (checked locally)'))).toBe(true);
        expect((await run(true))[0]!.validationReused).toBe(true);

        // Jenkins runs install/test/build itself; its statuses replace the local ones
        const [jenkins] = await run(false);
        expect(jenkins!.validationReused).toBe(false);
        expect(client.statuses.get(sha)!.some(s => s.description.endsWith(' (checked locally)'))).toBe(false);
    }, 180_000);

    it('checks that the base branch exists before Renovate runs', () => {
        const options = { repoUrl: 'https://github.com/o/app', provider: 'github', token: 't', remoteOverride: remote };
        expect(remoteBranchExists({ ...options, branch: 'dev' })).toBe(true);
        expect(remoteBranchExists({ ...options, branch: 'develop' })).toBe(false);
    });

    it('runs the gates as separate steps, like the Jenkins stages', async () => {
        const client = new FakeClient();
        const context = resolvePipelineContext({ provider: 'github', repoUrl: 'https://github.com/o/app', base: 'dev', work: path.join(root, 'work-steps'), reports: path.join(root, 'reports-steps') }, { RENOVATE_TOKEN: 't', BUILD_URL: 'https://jenkins.example/job/r/5/' }, root);
        const workspace = new RepoWorkspace({ root: context.workRoot, repoUrl: context.repoUrl, provider: 'github', token: 't', baseBranch: 'dev', remoteOverride: remote });
        const logs: string[] = [];
        const scanner = (o: { outputFile: string }) => { fs.writeFileSync(o.outputFile, '{"Results":[]}'); return { ok: true }; };
        const options = { context, client, workspace, fetchManifest: null, releaseSource: null, scanner, log: (m: string) => logs.push(m) };

        await expect(runGateStep('decide', options)).rejects.toThrow(/No checks in progress: run 'ruckus renovate validate --step impact'/);

        expect(await runGateStep('impact', options)).toEqual([]);
        expect(logs.join('\n')).toMatch(/Dependency impact:\n   renovate\/broken @ \w{7}: /);
        // 'pending' is on every branch from the first stage on
        expect(client.history.filter(h => h.state === 'pending')).toHaveLength(6);
        expect(client.history.every(h => h.state === 'pending')).toBe(true);

        // A stage of another build does not pick up this run's state
        await expect(runGateStep('cve', { ...options, context: { ...context, buildUrl: 'https://jenkins.example/job/r/6/' } })).rejects.toThrow(/belong to another build/);

        await runGateStep('cve', options);
        expect(logs.join('\n')).toContain('New vulnerabilities (HIGH/CRITICAL block):\n   renovate/broken: PASSED\n   renovate/good: PASSED');
        await runGateStep('application', options);
        expect(logs.join('\n')).toMatch(/Install, test and build:\n   renovate\/broken: failed at npm run test/);
        expect(client.history.every(h => h.state === 'pending')).toBe(true);

        const results = await runGateStep('decide', options);
        expect(results.map(r => [r.branch, r.decision.decision])).toEqual([['renovate/broken', 'BLOCKED'], ['renovate/good', 'PASSED']]);
        expect(client.history.filter(h => h.state !== 'pending')).toHaveLength(6);
        expect(fs.existsSync(path.join(context.reportsDir, 'renovate-broken', 'remediation', 'remediation-report.md'))).toBe(true);
        expect(fs.existsSync(path.join(context.reportsDir, 'renovate-good', 'validation.log'))).toBe(true);
        // The state is gone: a stray later stage cannot reuse it
        await expect(runGateStep('decide', options)).rejects.toThrow(/No checks in progress/);
    }, 120_000);

    it('posts statuses per candidate, then reports on open PRs', async () => {
        const client = new FakeClient();
        const context = resolvePipelineContext({ provider: 'github', repoUrl: 'https://github.com/o/app', base: 'dev', work: path.join(root, 'work'), reports: path.join(root, 'reports') }, { RENOVATE_TOKEN: 't' }, root);
        const workspace = new RepoWorkspace({ root: context.workRoot, repoUrl: context.repoUrl, provider: 'github', token: 't', baseBranch: 'dev', remoteOverride: remote });
        const scans: string[] = [];
        const results = await validateCandidates({
            context, client, workspace, fetchManifest: null, releaseSource: null,
            scanner: options => { scans.push(path.basename(options.directory)); fs.writeFileSync(options.outputFile, '{"Results":[]}'); return { ok: true }; }
        });

        expect(results.map(r => [r.branch, r.decision.decision])).toEqual([['renovate/broken', 'BLOCKED'], ['renovate/good', 'PASSED']]);
        expect(scans).toEqual(['baseline', 'candidate', 'baseline', 'candidate']);
        const good = results.find(r => r.branch === 'renovate/good')!;
        expect(good.validation).toEqual({ status: 'passed', ran: ['npm ci', 'npm run test', 'npm run build'] });
        expect((await client.getCommitStatuses(good.sha)).every(s => s.state === 'success')).toBe(true);
        // Each commit shows 'pending' for all three checks first, then the results
        const posted = client.history.filter(h => h.sha === good.sha).map(h => `${h.context}=${h.state}`);
        expect(posted).toEqual([
            'ruckus/dependency-impact=pending', 'ruckus/cve-delta=pending', 'ruckus/application=pending',
            'ruckus/dependency-impact=success', 'ruckus/cve-delta=success', 'ruckus/application=success'
        ]);
        const brokenReport = fs.readFileSync(path.join(context.reportsDir, 'renovate-broken', 'report.md'), 'utf-8');
        expect(brokenReport).toContain('## How to fix this update');
        expect(brokenReport).toContain('Make `npm run test` pass');
        const pack = JSON.parse(fs.readFileSync(path.join(context.reportsDir, 'renovate-broken', 'remediation', 'evidence-pack.json'), 'utf-8'));
        expect(pack).toMatchObject({ branch: 'renovate/broken', decision: 'BLOCKED', action: 'fix', packageManager: 'npm' });
        expect(results.find(r => r.branch === 'renovate/broken')!.remediation).toBe(true);
        expect(fs.existsSync(path.join(context.reportsDir, 'renovate-good', 'remediation'))).toBe(false);
        await expect(validateCandidates({ context, client, workspace, fetchManifest: null, releaseSource: null, only: ['renovate/nope'] })).rejects.toThrow(/Branch not found/);
        expect(fs.existsSync(path.join(context.workRoot, 'worktrees', 'renovate-good'))).toBe(false);

        // Second run: the passed commit is not installed again
        const again = await validateCandidates({ context, client, workspace, fetchManifest: null, releaseSource: null, only: ['renovate/good'], scanner: o => { fs.writeFileSync(o.outputFile, '{"Results":[]}'); return { ok: true }; } });
        expect(again[0]!.validationReused).toBe(true);

        // Renovate opened a PR for the green branch; the blocked one has none
        client.branches = results.map(r => ({ name: r.branch, sha: r.sha }));
        client.prs.push({ number: 7, url: 'u', title: 't', headBranch: 'renovate/good', baseBranch: 'dev', state: 'open' });
        const { rows, dashboard } = await publishResults({ context, client, results: again });
        expect(rows).toEqual([{ branch: 'renovate/good', decision: 'PASSED', pr: '#7', action: 'report posted' }]);
        // A re-check with nothing blocked and no earlier Dashboard comment posts nothing new
        expect(dashboard).toMatch(/nothing blocked \(re-checked branches updated\)/);
        expect(client.issueComments.every(c => c[2])).toBe(true);
        client.issueComments = [];
        expect(client.comments[0]![1]).toContain(REPORT_MARKER);
        expect(client.prs).toHaveLength(1);

        // A dry run posts nothing, not even 'pending'
        const before = client.history.length;
        await validateCandidates({ context: { ...context, dryRun: true }, client, workspace, fetchManifest: null, releaseSource: null, only: ['renovate/good'], scanner: o => { fs.writeFileSync(o.outputFile, '{"Results":[]}'); return { ok: true }; } });
        expect(client.history.length).toBe(before);

        // A full run lists the blocked branch on the Dashboard
        await publishResults({ context, client, results });
        expect(client.issueComments).toHaveLength(1);
        expect(client.issueComments[0]![1]).toContain('`renovate/broken` | ⛔ blocked');
        expect(client.issueComments[0]![2]).toBe(false);

        // The broken branch is fixed: a re-check of only that branch removes it from the list, the good one stays as it was
        const fixed = { ...results.find(r => r.branch === 'renovate/broken')!, decision: results.find(r => r.branch === 'renovate/good')!.decision, remediation: false };
        await publishResults({ context, client, results: [fixed] });
        const latest = client.issueComments[client.issueComments.length - 1]![1];
        expect(latest).toContain('No update is blocked');
    }, 120_000);
});
