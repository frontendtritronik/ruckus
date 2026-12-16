/**
 * Commands of the gated Jenkins pipeline (Ruckus Renovate v2):
 *   ruckus renovate prepare    check the agent: Node.js, git, npm, Trivy (downloaded when missing), pnpm / Yarn 1 (installed when the project needs one)
 *   ruckus renovate validate   run the three gates on every renovate/* branch, post 'ruckus/*' statuses
 *   ruckus renovate publish    open PRs for fixed branches, label PRs, post the report comments
 *
 * Common options: --provider, --repo-url, --base, --work <dir>, --reports <dir>, --dry-run
 * validate only:  --branch <name> (repeatable), --revalidate, --no-registry, --no-release-notes,
 *                 --timeout <minutes>, --trivy <path>,
 *                 --step impact|cve|application|decide (Jenkins: one stage per gate; default: all four)
 */
import { spawnSync } from 'child_process';
import * as path from 'path';
import { logger } from '../../core/logger';
import { createProviderClient } from '../../core/providers/client';
import { RENOVATE_MIN_NODE, nodeVersionError } from '../../core/renovate';
import { npmViewFetcher } from '../../core/renovate/impact/manifest-diff';
import { PipelineArgs, PipelineContext, resolvePipelineContext } from '../../core/renovate/pipeline/context';
import { CandidateResult, GATE_STEPS, GateStep, readResults, runGateStep, validateCandidates } from '../../core/renovate/pipeline/gate';
import { publishResults } from '../../core/renovate/pipeline/publish';
import { RepoWorkspace, remoteBranchExists } from '../../core/renovate/pipeline/workspace';
import { GitHubReleaseSource } from '../../core/renovate/release/github-releases';
import { TrivyResolution, ensureTrivy } from '../../core/renovate/security/trivy-install';
import { ProjectCheck, inspectProject } from '../../core/renovate/pipeline/project-checks';
import { ToolResolution, YARN1_VERSION, describeTool, ensurePnpm, ensureYarn1, pnpmRequirement, writeToolLaunchers } from '../../core/renovate/validation/package-manager-tools';
import { githubComToken } from './renovate-analyze';

export interface PipelineCliArgs extends PipelineArgs {
    branches: string[];
    revalidate: boolean;
    registry: boolean;
    releaseNotes: boolean;
    timeoutMinutes?: number;
    trivy?: string;
    step?: GateStep;
}

const VALUE_OPTIONS: Record<string, keyof PipelineCliArgs> = {
    '--provider': 'provider', '--repo-url': 'repoUrl', '--base': 'base', '--work': 'work', '--reports': 'reports', '--trivy': 'trivy'
};

/** RECHECK_BRANCH comes from a Jenkins form (and 'check --branch' from a terminal): accept only Renovate branch names */
export function renovateBranchName(value: string): string {
    const branch = value.trim();
    if (!/^renovate\/[\w./@+-]+$/.test(branch) || branch.includes('..')) throw new Error(`'${branch}' is not a Renovate branch name (expected renovate/...).`);
    return branch;
}

export function parsePipelineArgs(args: string[]): PipelineCliArgs {
    const parsed: PipelineCliArgs = { branches: [], revalidate: false, registry: true, releaseNotes: true, dryRun: false };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        const flags: Record<string, () => void> = {
            '--dry-run': () => { parsed.dryRun = true; },
            '--revalidate': () => { parsed.revalidate = true; },
            '--no-registry': () => { parsed.registry = false; },
            '--no-release-notes': () => { parsed.releaseNotes = false; }
        };
        if (flags[arg]) { flags[arg]!(); continue; }
        const value = args[i + 1];
        if (arg !== '--branch' && arg !== '--timeout' && arg !== '--step' && !VALUE_OPTIONS[arg]) throw new Error(`Unknown option '${arg}'.`);
        if (!value || value.startsWith('--')) throw new Error(`Option ${arg} needs a value.`);
        i++;
        if (arg === '--branch') parsed.branches.push(renovateBranchName(value));
        else if (arg === '--step') {
            if (!(GATE_STEPS as readonly string[]).includes(value)) throw new Error(`--step must be one of: ${GATE_STEPS.join(', ')}.`);
            parsed.step = value as GateStep;
        }
        else if (arg === '--timeout') {
            const minutes = Number(value);
            if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--timeout needs a number of minutes.');
            parsed.timeoutMinutes = minutes;
        } else {
            (parsed as unknown as Record<string, string>)[VALUE_OPTIONS[arg]!] = value;
        }
    }
    return parsed;
}

/** GitHub release notes token: the Renovate token itself when the repository is on github.com. */
function releaseNotesToken(context: PipelineContext): string | undefined {
    return githubComToken() ?? (context.provider === 'github' && context.host.toLowerCase() === 'github.com' ? context.token : undefined);
}

function toolVersion(command: string): string | null {
    const result = spawnSync(command, { shell: true, encoding: 'utf-8', windowsHide: true });
    return result.status === 0 ? (result.stdout ?? '').trim().split(/\r?\n/)[0] ?? '' : null;
}

export function describeTrivy(trivy: Extract<TrivyResolution, { ok: true }>): string {
    const relative = trivy.location ? path.relative(process.cwd(), trivy.location) : '';
    // Inside the workspace (Jenkins) a short relative path; the per-user cache of 'check' in full
    const where = !trivy.location ? '' : relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : trivy.location;
    if (trivy.source === 'downloaded') return `${trivy.version} (downloaded to ${where}, checksum verified)`;
    if (trivy.source === 'cached') return `${trivy.version} (from ${where})`;
    if (trivy.source === 'option') return `${trivy.version} (${trivy.executable})`;
    return `${trivy.version} (on PATH)`;
}

/**
 * project: the project checks for 'check', which reads its own clone of the development branch
 * (in Jenkins the workspace is a checkout of it, so the current folder is checked).
 */
export async function runPrepare(args: PipelineCliArgs, options: { project?: ProjectCheck } = {}): Promise<number> {
    const machine = args.local ? 'This computer' : 'Agent';
    console.log(`\nChecking ${args.local ? 'this computer' : 'this agent'} for the Ruckus Renovate pipeline:`);
    let ok = true;
    const row = (good: boolean, name: string, detail: string) => {
        console.log(`   [${good ? '✓' : '✗'}] ${name.padEnd(8)} ${detail}`);
        if (!good) ok = false;
    };

    const nodeError = nodeVersionError();
    row(!nodeError, 'Node.js', nodeError ?? `${process.versions.node} (needs ${RENOVATE_MIN_NODE}+)`);

    const git = toolVersion('git --version');
    const gitVersion = git?.match(/(\d+)\.(\d+)/);
    const gitOk = !!gitVersion && (Number(gitVersion[1]) > 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) >= 31));
    row(gitOk, 'git', git ? `${git}${gitOk ? '' : ' (needs 2.31 or newer)'}` : 'not found on PATH');

    const npm = toolVersion('npm --version');
    row(!!npm, 'npm', npm ?? 'not found on PATH');

    const toolsRoot = path.resolve(args.tools ?? args.work ?? '.ruckus');
    const trivy = await ensureTrivy({ workRoot: toolsRoot, explicit: args.trivy, log: message => console.log(`   ${message}`) });
    row(trivy.ok, 'Trivy', trivy.ok ? describeTrivy(trivy) : trivy.error);

    // In Jenkins the repository and base branch are known; locally this is skipped without settings
    let context: PipelineContext | null = null;
    try {
        context = resolvePipelineContext(args);
    } catch {
        console.log('   [i] Repo     not checked (no repository settings; Jenkins sets them)');
    }
    if (context) {
        let exists = false;
        let error = '';
        try {
            exists = remoteBranchExists({ repoUrl: context.repoUrl, provider: context.provider, token: context.token, branch: context.baseBranch });
        } catch (e) {
            error = (e as Error).message.split('\n').find(line => /fatal|error/i.test(line)) ?? 'git ls-remote failed';
        }
        row(exists, 'Repo', exists
            ? `${context.repo}, branch '${context.baseBranch}' found`
            : error
                ? `cannot reach ${context.repo}: ${error.replace(/Basic \S+/g, 'Basic ***')}. Check the network and ${args.local ? "the token saved by 'ruckus renovate init'" : "the 'renovate-token-id' credential"}.`
                : `branch '${context.baseBranch}' does not exist in ${context.repo}. Renovate is not started, because it would close every Renovate PR. Run 'ruckus renovate automate' again after renaming the development branch.`);
    }

    // The workspace is a checkout of the development branch: warn about what would fail on every branch
    let warnings = 0;
    const inspected = options.project ?? inspectProject(process.cwd());
    for (const project of inspected.rows) {
        if (project.level === 'warning') warnings++;
        console.log(`   [${project.level === 'warning' ? '!' : 'i'}] ${project.name.padEnd(8)} ${project.detail}`);
    }

    // pnpm / Yarn 1 for Renovate (from PATH: launchers in <work>/bin) and for install/test/build
    const manager = inspected.project?.lockfile.manager;
    const toolOptions = { toolsRoot, log: (message: string) => console.log(`   ${message}`) };
    let tool: ToolResolution | null = null;
    if (manager === 'pnpm') {
        tool = ensurePnpm(pnpmRequirement(inspected.project!.manifest, inspected.project!.lockfile.lockText), toolOptions);
        row(tool.ok, 'pnpm', tool.ok ? describeTool(tool) : `${tool.error} Renovate cannot update pnpm-lock.yaml without it.`);
    } else if (manager === 'yarn') {
        tool = ensureYarn1(toolOptions);
        if (tool.ok) {
            row(true, 'Yarn', describeTool(tool));
        } else {
            warnings++;
            console.log(`   [!] Yarn     ${tool.error} Install/test/build uses npx yarn@${YARN1_VERSION}, but Renovate cannot update yarn.lock.`);
        }
    } else {
        const yarn = toolVersion('yarn --version');
        console.log(`   [i] Yarn     ${yarn ? yarn : 'not installed (Yarn v1 projects use npx yarn@1.22.22)'}`);
    }
    try {
        writeToolLaunchers(path.join(path.resolve(args.work ?? '.ruckus'), 'bin'), tool ? [tool] : []);
    } catch (error) {
        row(false, 'Tools', `could not write the launchers for Renovate: ${(error as Error).message}`);
    }

    if (ok && warnings) logger.warning(`${machine} is ready, but read the ${warnings} item(s) marked [!] above.`);
    else if (ok) logger.success(`${machine} is ready.`);
    else logger.error(`${machine} is not ready: fix the items marked [✗].`);
    return ok ? 0 : 1;
}

function printResults(results: CandidateResult[]): void {
    if (!results.length) return;
    console.log('\nSummary:');
    for (const r of results) {
        const statuses = r.decision.statuses.map(s => `${s.context.replace('ruckus/', '')}=${s.state === 'success' ? 'green' : 'red'}`).join(' ');
        console.log(`   ${r.decision.decision.padEnd(13)} ${r.branch} (${statuses})`);
    }
}

export async function runValidate(args: PipelineCliArgs): Promise<number> {
    const context = resolvePipelineContext(args);
    const client = createProviderClient({ provider: context.provider, host: context.host, repo: context.repo, token: context.token });
    const workspace = new RepoWorkspace({ root: context.workRoot, repoUrl: context.repoUrl, provider: context.provider, token: context.token, baseBranch: context.baseBranch });
    if (context.dryRun && (!args.step || args.step === 'impact' || args.step === 'decide')) logger.warning('Dry run: checks run, but no statuses are posted.');
    // Normally ready since 'prepare'; without Trivy the CVE check of every branch reports the error
    let trivyExecutable = args.trivy;
    if (!args.step || args.step === 'cve') {
        const trivy = await ensureTrivy({ workRoot: context.toolsRoot, explicit: args.trivy, log: message => console.log(message) });
        if (trivy.ok) {
            console.log(`Trivy ${describeTrivy(trivy)}`);
            trivyExecutable = trivy.executable;
        } else {
            logger.warning(`Trivy: ${trivy.error}`);
        }
    }

    const options: Parameters<typeof validateCandidates>[0] = {
        context,
        client,
        workspace,
        // The project's own .npmrc (Jenkins workspace = checkout of the development branch) applies
        fetchManifest: args.registry ? npmViewFetcher({ cwd: process.cwd() }) : null,
        releaseSource: args.releaseNotes ? new GitHubReleaseSource({ token: releaseNotesToken(context) }) : null,
        trivyExecutable,
        revalidate: args.revalidate,
        only: args.branches,
        timeoutMs: args.timeoutMinutes ? args.timeoutMinutes * 60_000 : undefined,
        log: message => console.log(message)
    };
    const results = args.step ? await runGateStep(args.step, options) : await validateCandidates(options);
    if (args.step && args.step !== 'decide') return 0;
    printResults(results);
    console.log(`\nReports: ${context.reportsDir}`);
    const unposted = results.filter(r => !context.dryRun && !r.statusesPosted);
    if (unposted.length) {
        logger.error(`Statuses could not be posted for ${unposted.length} branch(es); Renovate cannot open their PRs. Check the token's permissions.`);
        return 1;
    }
    return 0;
}

export async function runPublish(args: PipelineCliArgs): Promise<number> {
    const context = resolvePipelineContext(args);
    const client = createProviderClient({ provider: context.provider, host: context.host, repo: context.repo, token: context.token });
    const results = readResults(context.reportsDir);
    if (!results.length) logger.warning(`No results in ${context.reportsDir}. Run 'ruckus renovate validate' first.`);
    const { rows } = await publishResults({ context, client, results, log: message => console.log(message) });
    if (rows.length) {
        console.log('\nPull requests:');
        for (const r of rows) console.log(`   ${r.decision.padEnd(13)} ${r.branch.padEnd(40)} ${r.pr.padEnd(6)} ${r.action}`);
    }
    return 0;
}
