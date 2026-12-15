/**
 * Settings for the gated pipeline commands (validate, publish). In Jenkins they come from the
 * environment the generated Jenkinsfile sets; on a developer machine from ruckus.json and the token
 * saved by 'ruckus renovate init'. Command-line options win over both.
 */
import * as path from 'path';
import { DEFAULT_RENOVATE_GIT_AUTHOR, gitAuthorEmail, loadConfig } from '../../config';
import { getSecureToken } from '../../credentials';
import { Provider, isSupportedProvider } from '../../providers/api-base';

export interface PipelineContext {
    provider: Provider;
    host: string;
    /** 'owner/name' or 'group/subgroup/name' */
    repo: string;
    repoUrl: string;
    baseBranch: string;
    token: string;
    /** Email Renovate commits with; other authors mean a developer edited the branch */
    botEmail: string;
    /** Ruckus' clone and scratch files */
    workRoot: string;
    /** Trivy and its vulnerability database; the work folder in Jenkins, shared per user for 'check' */
    toolsRoot: string;
    reportsDir: string;
    /** Started by 'ruckus renovate check' on a developer machine, not by Jenkins */
    local: boolean;
    dryRun: boolean;
    /** 'New PRs per run' from init: also caps the PRs Ruckus opens for fixed branches */
    prLimit?: number;
    /** Jenkins build page, used to link statuses to the archived reports */
    buildUrl?: string;
    /** Jenkins job page, for 'Build with Parameters' links */
    jobUrl?: string;
}

export interface PipelineArgs {
    provider?: string;
    repoUrl?: string;
    base?: string;
    work?: string;
    reports?: string;
    /** Folder for Trivy and its database (default: the work folder) */
    tools?: string;
    /** A local run ('ruckus renovate check'): statuses say so */
    local?: boolean;
    dryRun?: boolean;
}

export function parseRepoUrl(repoUrl: string): { host: string; repo: string } {
    const match = repoUrl.trim().match(/^https?:\/\/([^/]+)\/(.+?)(?:\.git)?\/*$/);
    if (!match || !match[2]!.includes('/')) throw new Error(`Invalid repository URL '${repoUrl}'. Expected https://host/owner/repository.`);
    return { host: match[1]!, repo: match[2]! };
}

/** The gitAuthor inside RENOVATE_CONFIG (Jenkins) or ruckus.json, or the default bot identity. */
export function botEmailFrom(env: NodeJS.ProcessEnv, configured?: string): string {
    try {
        const fromEnv = JSON.parse(env.RENOVATE_CONFIG ?? '{}').gitAuthor;
        if (typeof fromEnv === 'string' && fromEnv.includes('@')) return gitAuthorEmail(fromEnv);
    } catch {
        // fall through
    }
    return gitAuthorEmail(configured ?? DEFAULT_RENOVATE_GIT_AUTHOR);
}

export function resolvePipelineContext(args: PipelineArgs, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): PipelineContext {
    let config: ReturnType<typeof loadConfig> | null = null;
    const fromConfig = () => (config ??= loadConfig());

    const provider = (args.provider ?? env.RENOVATE_PLATFORM ?? fromConfig().renovateProvider ?? '').toLowerCase();
    if (!isSupportedProvider(provider)) throw new Error(`Unknown provider '${provider || '(none)'}'. Run 'ruckus renovate init' or pass --provider github|gitlab|gitea.`);

    const repoUrl = args.repoUrl ?? env.RUCKUS_REPO_URL ?? fromConfig().renovateRepoUrl;
    if (!repoUrl) throw new Error("No repository URL. Run 'ruckus renovate init' or pass --repo-url.");
    const { host, repo } = parseRepoUrl(repoUrl);

    const baseBranch = args.base ?? env.RUCKUS_BASE_BRANCH;
    if (!baseBranch) throw new Error("No development branch. Pass --base <branch> (the generated Jenkinsfile sets RUCKUS_BASE_BRANCH).");

    const token = env.RENOVATE_TOKEN || getSecureToken(provider);
    if (!token) throw new Error(`No ${provider} token: set RENOVATE_TOKEN (Jenkins does this from 'renovate-token-id') or run 'ruckus renovate init'.`);

    return {
        provider,
        host,
        repo,
        repoUrl,
        baseBranch,
        token,
        botEmail: botEmailFrom(env, env.RENOVATE_CONFIG ? undefined : fromConfigSafe(fromConfig)),
        workRoot: path.resolve(cwd, args.work ?? '.ruckus'),
        toolsRoot: path.resolve(cwd, args.tools ?? args.work ?? '.ruckus'),
        reportsDir: path.resolve(cwd, args.reports ?? 'ruckus-reports'),
        local: args.local ?? false,
        dryRun: args.dryRun ?? false,
        prLimit: prLimitFrom(env, () => fromConfigSafeLimit(fromConfig)),
        buildUrl: env.BUILD_URL || undefined,
        jobUrl: env.JOB_URL || undefined
    };
}

/** prHourlyLimit inside RENOVATE_CONFIG (Jenkins), else from ruckus.json */
export function prLimitFrom(env: NodeJS.ProcessEnv, configured: () => number | undefined): number | undefined {
    try {
        const limit = JSON.parse(env.RENOVATE_CONFIG ?? '{}').prHourlyLimit;
        if (Number.isInteger(limit) && limit > 0) return limit;
    } catch {
        // fall through
    }
    return env.RENOVATE_CONFIG ? undefined : configured();
}

function fromConfigSafeLimit(read: () => ReturnType<typeof loadConfig>): number | undefined {
    try {
        const limit = read().renovate?.prHourlyLimit;
        return Number.isInteger(limit) && limit! > 0 ? limit : undefined;
    } catch {
        return undefined;
    }
}

function fromConfigSafe(read: () => ReturnType<typeof loadConfig>): string | undefined {
    try {
        return read().renovate?.gitAuthor;
    } catch {
        return undefined;
    }
}

/** Link to an archived report file of this Jenkins build. */
export function artifactUrl(context: Pick<PipelineContext, 'buildUrl'>, relativePath: string): string | undefined {
    if (!context.buildUrl) return undefined;
    return `${context.buildUrl.replace(/\/?$/, '/')}artifact/ruckus-reports/${relativePath.split(path.sep).join('/')}`;
}
