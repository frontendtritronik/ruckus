/**
 * ruckus renovate check: the gated Jenkins pipeline, on demand, on this computer.
 *
 *   ruckus renovate check                              every renovate/* branch, like a scheduled Jenkins build
 *   ruckus renovate check --branch renovate/axios-1.x  only that branch, like Build with Parameters > RECHECK_BRANCH
 *   --dry-run   everything runs, nothing is pushed or posted (DRY_RUN)
 *   --force     run even though another run (usually the Jenkins job) is checking the same branches
 *
 * Same order and the same code as the Jenkinsfile: Prepare, Renovate (branches only, PRs wait for green
 * statuses), the three checks, Renovate (opens PRs for green branches), publish. Settings and the token come
 * from 'ruckus renovate init'; Trivy, and pnpm or Yarn 1 for projects that use them, are installed when
 * missing. Nothing is written into the project: the clone, reports, tools and Renovate logs go to the
 * per-user cache folder.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { resolveDevBranch, resolveRepoContext } from '../../core/automate';
import { logger } from '../../core/logger';
import { Provider, isSupportedProvider } from '../../core/providers/api-base';
import { ProviderClient, createProviderClient } from '../../core/providers/client';
import { RENOVATE_PACKAGE, buildRenovateEnv, loadRenovateSettings, nodeVersionError } from '../../core/renovate';
import { findActiveRuns, localRunPaths, LocalRunPaths } from '../../core/renovate/pipeline/local-run';
import { ProjectCheck, inspectProjectAt } from '../../core/renovate/pipeline/project-checks';
import { withToolsPath } from '../../core/renovate/validation/package-manager-tools';
import { RepoWorkspace } from '../../core/renovate/pipeline/workspace';
import { PipelineCliArgs, renovateBranchName, runPrepare, runPublish, runValidate } from './renovate-pipeline';

export interface CheckArgs {
    /** Only this renovate/* branch; Renovate's first pass is skipped */
    branch?: string;
    dryRun: boolean;
    force: boolean;
}

export function parseCheckArgs(args: string[]): CheckArgs {
    const parsed: CheckArgs = { dryRun: false, force: false };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === '--dry-run') parsed.dryRun = true;
        else if (arg === '--force') parsed.force = true;
        else if (arg === '--branch') {
            const value = args[++i];
            if (!value || value.startsWith('--')) throw new Error('Option --branch needs a value, for example --branch renovate/axios-1.x.');
            if (parsed.branch) throw new Error('One --branch per run. Leave it out to check every Renovate branch.');
            parsed.branch = renovateBranchName(value);
        } else {
            throw new Error(`Unknown option '${arg}'. Use --branch <renovate/...>, --dry-run or --force.`);
        }
    }
    return parsed;
}

export interface CheckTarget {
    provider: Provider;
    host: string;
    /** 'owner/name' */
    repo: string;
    repoUrl: string;
    token: string;
    baseBranch: string;
}

/** Everything 'check' touches outside its own logic; tests replace these */
export interface CheckDeps {
    resolveTarget(): Promise<CheckTarget>;
    settings(): ReturnType<typeof loadRenovateSettings>;
    client(target: CheckTarget): ProviderClient;
    /** Project checks for Prepare, read from Ruckus' clone of the development branch */
    project(target: CheckTarget, paths: LocalRunPaths): ProjectCheck;
    /** Runs Renovate once and returns its exit code */
    renovate(repo: string, env: NodeJS.ProcessEnv): number;
    prepare: typeof runPrepare;
    validate: typeof runValidate;
    publish: typeof runPublish;
    cacheDir?: string;
    log(message: string): void;
}

export const defaultCheckDeps: CheckDeps = {
    async resolveTarget() {
        const { provider, host, repoTarget, token, headers } = resolveRepoContext();
        if (!isSupportedProvider(provider)) throw new Error(`Unknown provider '${provider}'. Run 'ruckus renovate init'.`);
        const dev = await resolveDevBranch(provider, host, repoTarget, headers);
        return { provider, host, repo: repoTarget, repoUrl: `https://${host}/${repoTarget}`, token, baseBranch: dev.name };
    },
    settings: () => loadRenovateSettings(),
    client: target => createProviderClient({ provider: target.provider, host: target.host, repo: target.repo, token: target.token }),
    project(target, paths) {
        try {
            const workspace = new RepoWorkspace({ root: paths.work, repoUrl: target.repoUrl, provider: target.provider, token: target.token, baseBranch: target.baseBranch });
            workspace.sync();
            return inspectProjectAt(workspace.dir, workspace.baseRef());
        } catch (error) {
            return { rows: [{ level: 'warning', name: 'Project', detail: `not checked: ${(error as Error).message}` }], project: null };
        }
    },
    renovate(repo, env) {
        // repo is validated (owner/name characters only) before it reaches the shell
        const result = spawnSync(`npx --yes ${RENOVATE_PACKAGE} ${repo}`, { shell: true, stdio: 'inherit', env, windowsHide: true });
        return result.status ?? 1;
    },
    prepare: runPrepare,
    validate: runValidate,
    publish: runPublish,
    log: message => console.log(message)
};

/** The Renovate environment of the Jenkinsfile, with the token from 'init'; info on screen, debug in the log file */
export function checkRenovateEnv(target: CheckTarget, settings: ReturnType<typeof loadRenovateSettings>, options: { dryRun: boolean; logFile: string }, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const result: NodeJS.ProcessEnv = {
        ...env,
        ...buildRenovateEnv({ provider: target.provider, host: target.host, baseBranch: target.baseBranch, settings, prCreation: 'status-success' }),
        RENOVATE_TOKEN: target.token,
        LOG_LEVEL: 'info',
        LOG_FILE: options.logFile,
        LOG_FILE_LEVEL: 'debug'
    };
    delete result.RENOVATE_DRY_RUN;
    if (options.dryRun) result.RENOVATE_DRY_RUN = 'full';
    // As in the Jenkinsfile: on github.com the Renovate token already reads release notes
    const onGitHubCom = target.provider === 'github' && target.host.toLowerCase() === 'github.com';
    const releaseNotes = onGitHubCom ? undefined : env.RENOVATE_GITHUB_COM_TOKEN || env.GITHUB_TOKEN || undefined;
    if (releaseNotes) result.RENOVATE_GITHUB_COM_TOKEN = releaseNotes;
    return result;
}

export async function runCheck(args: CheckArgs, deps: CheckDeps = defaultCheckDeps): Promise<{ exitCode: number; target?: CheckTarget }> {
    const log = deps.log;
    const nodeError = nodeVersionError();
    if (nodeError) throw new Error(nodeError);

    const target = await deps.resolveTarget();
    if (!/^[\w.-]+(\/[\w.-]+)+$/.test(target.repo)) throw new Error(`Unexpected repository path '${target.repo}'.`);
    const paths = localRunPaths(target.host, target.repo, deps.cacheDir);
    fs.mkdirSync(paths.work, { recursive: true });
    const settings = deps.settings();
    const pipelineArgs: PipelineCliArgs = {
        branches: args.branch ? [args.branch] : [],
        revalidate: false,
        registry: true,
        releaseNotes: true,
        provider: target.provider,
        repoUrl: target.repoUrl,
        base: target.baseBranch,
        work: paths.work,
        reports: paths.reports,
        tools: paths.tools,
        local: true,
        dryRun: args.dryRun
    };

    const stage = (name: string) => log(`\n━━ ${name} ${'━'.repeat(Math.max(3, 60 - name.length))}`);
    log(`\nRuckus Renovate check of ${target.repo}, development branch '${target.baseBranch}'`);
    log(`   ${args.branch ? `Only ${args.branch} (like RECHECK_BRANCH in Jenkins)` : 'Every Renovate branch (like a scheduled Jenkins build)'}${args.dryRun ? ', dry run: nothing is pushed or posted' : ''}`);
    log(`   Files: ${paths.work}`);

    stage('Prepare');
    if (await deps.prepare(pipelineArgs, { project: deps.project(target, paths) }) !== 0) {
        logger.error('Stopped: fix the items marked [✗] above, then run the check again.');
        return { exitCode: 1, target };
    }

    // A dry run changes nothing, so it can't collide with another run
    if (!args.dryRun && !args.force) {
        const active = await findActiveRuns(deps.client(target), { only: args.branch ? [args.branch] : undefined });
        if (active.length) {
            for (const run of active) log(`   ${run.branch}: checks marked as running ${run.minutes} min ago`);
            logger.error('Another run (usually the Jenkins job) is checking these branches right now. Two runs at once post conflicting statuses. '
                + 'Wait until it finishes, or run again with --force if no other run is active (for example after you stopped a check).');
            return { exitCode: 1, target };
        }
    }

    const renovatePass = (name: string, file: string): boolean => {
        stage(name);
        const logFile = path.join(paths.work, file);
        fs.rmSync(logFile, { force: true });
        // As in the Jenkinsfile: the pnpm / Yarn that Prepare provided come first on PATH
        const env = withToolsPath(checkRenovateEnv(target, settings, { dryRun: args.dryRun, logFile }), [path.join(paths.work, 'bin')]);
        const code = deps.renovate(target.repo, env);
        if (code !== 0) logger.error(`Renovate failed (exit code ${code}). Full log: ${logFile}`);
        return code === 0;
    };

    if (args.branch) {
        stage('Renovate: update branches');
        log(`   Skipped: ${args.branch} is checked exactly as it is.`);
    } else if (!renovatePass('Renovate: update branches', 'renovate-update-branches.log')) {
        return { exitCode: 1, target };
    }

    stage('Ruckus: checks (dependency impact, vulnerabilities, install/test/build)');
    const validated = await deps.validate(pipelineArgs);
    if (validated !== 0) return { exitCode: validated, target };

    if (!renovatePass('Renovate: open PRs', 'renovate-open-prs.log')) return { exitCode: 1, target };

    stage('Ruckus: publish');
    await deps.publish(pipelineArgs);

    stage('Done');
    log(`   Reports and fix guides: ${paths.reports}`);
    log(`   Renovate logs: ${paths.work}${path.sep}renovate-*.log`);
    if (args.dryRun) log('   Dry run: no branch, status, PR or comment was changed.');
    else log('   Statuses posted by this run end in "(checked locally)". The next Jenkins run checks the branches again on the agent.');
    return { exitCode: 0, target };
}
