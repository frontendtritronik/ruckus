import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parsePipelineArgs } from '../cli/commands/renovate-pipeline';
import { GITHUB_COM_TOKEN_CREDENTIAL, JENKINS_TOKEN_CREDENTIAL, RUCKUS_PACKAGE_SPEC, generateJenkinsfile } from '../core/automate';
import { BranchInfo, CommitStatus, ProviderClient, PullRequestInfo } from '../core/providers/client';
import { RENOVATE_PACKAGE } from '../core/renovate';
import { artifactUrl, botEmailFrom, parseRepoUrl, resolvePipelineContext } from '../core/renovate/pipeline/context';
import { reusableValidation, validateCandidates } from '../core/renovate/pipeline/gate';
import { publishResults } from '../core/renovate/pipeline/publish';
import { RepoWorkspace, cloneUrl, gitAuthEnv, remoteBranchExists, safeName } from '../core/renovate/pipeline/workspace';
import { RUCKUS_STATUS_CONTEXTS, openPrsForEditedBranches } from '../core/renovate/edited-branches';
import { prLimitFrom } from '../core/renovate/pipeline/context';
import { MAX_COMMENT_LENGTH, REPORT_MARKER, renderCandidateReport } from '../core/renovate/reporting/markdown-renderer';
import { decideCandidate } from '../core/renovate/reporting/status-policy';
import { compareTrivyReports, cveError } from '../core/renovate/security/cve-delta';
import { trivyScanArgs } from '../core/renovate/security/trivy';
import { hasRealScript, sanitizedEnv, stepLabel, validationSteps } from '../core/renovate/validation/run-validation';

const SETTINGS = { cron: '59 23 * * *', branchLimit: 10, prHourlyLimit: 2 };

function renovateConfig(file: string): Record<string, unknown> {
    const line = file.split('\n').find(l => l.includes('RENOVATE_CONFIG ='))!;
    return JSON.parse(line.slice(line.indexOf("'") + 1, line.lastIndexOf("'")));
}

describe('gated Jenkinsfile', () => {
    it('runs Renovate twice around the Ruckus check, with status-gated PRs', () => {
        const file = generateJenkinsfile('gitlab', 'group/project', 'gitlab.company.example', 'dev', SETTINGS);
        const stages = [...file.matchAll(/stage\('([^']+)'\)/g)].map(m => m[1]);
        expect(stages).toEqual(['Prepare', 'Renovate: update branches', 'Ruckus: check branches', 'Renovate: open PRs', 'Ruckus: publish']);
        expect(file.match(new RegExp(`npx --yes ${RENOVATE_PACKAGE.replace(/\./g, '\\.')} group/project`, 'g'))).toHaveLength(2);
        expect(renovateConfig(file)).toMatchObject({ prCreation: 'status-success', automerge: false, dependencyDashboard: { enabled: true } });
        expect(file).toContain(`credentials('${JENKINS_TOKEN_CREDENTIAL}')`);
        expect(file).toContain(`RUCKUS_PACKAGE = '${RUCKUS_PACKAGE_SPEC}'`);
        expect(file).toContain("RUCKUS_REPO_URL = 'https://gitlab.company.example/group/project'");
        expect(file).toContain("RUCKUS_BASE_BRANCH = 'dev'");
        expect(file).toContain("booleanParam(name: 'DRY_RUN', defaultValue: false");
        expect(file).toContain('RENOVATE_DRY_RUN=full');
        expect(file).toContain("archiveArtifacts artifacts: 'ruckus-reports/**'");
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
        expect(() => parsePipelineArgs(['--base'])).toThrow(/needs a value/);
        expect(() => parsePipelineArgs(['--timeout', 'x'])).toThrow(/minutes/);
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

class FakeClient implements ProviderClient {
    readonly provider = 'github' as const;
    statuses = new Map<string, CommitStatus[]>();
    branches: BranchInfo[] = [];
    prs: PullRequestInfo[] = [];
    labels: Array<[number, string[]]> = [];
    comments: Array<[number, string]> = [];
    authors = new Map<string, string>();

    async listBranches(prefix: string) { return this.branches.filter(b => b.name.startsWith(prefix)); }
    async getCommitAuthorEmail(sha: string) { return this.authors.get(sha) ?? 'renovate-bot@ruckus.local'; }
    async getCommitStatuses(sha: string) { return this.statuses.get(sha) ?? []; }
    async setCommitStatus(sha: string, status: CommitStatus) {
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
    async upsertComment(pr: number, _marker: string, body: string) { this.comments.push([pr, body]); }
}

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

    it('checks that the base branch exists before Renovate runs', () => {
        const options = { repoUrl: 'https://github.com/o/app', provider: 'github', token: 't', remoteOverride: remote };
        expect(remoteBranchExists({ ...options, branch: 'dev' })).toBe(true);
        expect(remoteBranchExists({ ...options, branch: 'develop' })).toBe(false);
    });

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
        expect(fs.readFileSync(path.join(context.reportsDir, 'renovate-broken', 'report.md'), 'utf-8')).toContain('npm run test');
        expect(fs.existsSync(path.join(context.workRoot, 'worktrees', 'renovate-good'))).toBe(false);

        // Second run: the passed commit is not installed again
        const again = await validateCandidates({ context, client, workspace, fetchManifest: null, releaseSource: null, only: ['renovate/good'], scanner: o => { fs.writeFileSync(o.outputFile, '{"Results":[]}'); return { ok: true }; } });
        expect(again[0]!.validationReused).toBe(true);

        // Renovate opened a PR for the green branch; the blocked one has none
        client.branches = results.map(r => ({ name: r.branch, sha: r.sha }));
        client.prs.push({ number: 7, url: 'u', title: 't', headBranch: 'renovate/good', baseBranch: 'dev', state: 'open' });
        const { rows } = await publishResults({ context, client, results: again });
        expect(rows).toEqual([{ branch: 'renovate/good', decision: 'PASSED', pr: '#7', action: 'report posted' }]);
        expect(client.comments[0]![1]).toContain(REPORT_MARKER);
        expect(client.prs).toHaveLength(1);
    }, 120_000);
});
