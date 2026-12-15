/**
 * Ruckus' own clone of the target repository for the gated pipeline (default '.ruckus/repo').
 * It is independent of how Jenkins checked out the Jenkinsfile, and survives between runs in the
 * Jenkins workspace, so later runs only fetch.
 *
 * The token is passed to git through environment variables (GIT_CONFIG_COUNT / KEY / VALUE, git 2.31+),
 * never in the URL or on the command line, so it can't appear in logs, process lists or .git/config.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export const RENOVATE_BRANCH_PREFIX = 'renovate/';

/** Username for HTTP basic auth with a personal access token. */
export function gitTokenUser(provider: string): string {
    if (provider === 'github') return 'x-access-token';
    if (provider === 'gitlab') return 'oauth2';
    return 'ruckus'; // Gitea accepts any username with a token as password
}

export function gitAuthEnv(provider: string, token: string): Record<string, string> {
    const basic = Buffer.from(`${gitTokenUser(provider)}:${token}`).toString('base64');
    return {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
        GIT_TERMINAL_PROMPT: '0'
    };
}

/** Clone URL without credentials; rejects URLs that already embed them. */
export function cloneUrl(repoUrl: string): string {
    const url = new URL(repoUrl);
    if (url.username || url.password) throw new Error('The repository URL must not contain credentials. Remove the user:password@ part.');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`Unsupported repository URL '${repoUrl}': use the https:// address.`);
    return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\.git$/, '')}.git`;
}

/**
 * Whether the branch exists on the remote. Checked before Renovate runs: with a missing base branch,
 * Renovate treats every renovate/* branch as stale, deletes them and autocloses their PRs.
 */
export function remoteBranchExists(options: { repoUrl: string; provider: string; token: string; branch: string; remoteOverride?: string }): boolean {
    const output = execFileSync('git', ['ls-remote', '--heads', options.remoteOverride ?? cloneUrl(options.repoUrl), `refs/heads/${options.branch}`], {
        env: { ...process.env, ...gitAuthEnv(options.provider, options.token) },
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 60_000
    });
    return output.trim().length > 0;
}

export interface Candidate {
    branch: string;
    sha: string;
}

export class RepoWorkspace {
    readonly dir: string;
    private readonly env: NodeJS.ProcessEnv;

    constructor(readonly options: {
        root: string;
        repoUrl: string;
        provider: string;
        token: string;
        baseBranch: string;
        /** Tests only: clone from this path instead of the https URL */
        remoteOverride?: string;
    }) {
        this.dir = path.resolve(options.root, 'repo');
        this.env = { ...process.env, ...gitAuthEnv(options.provider, options.token) };
    }

    git(args: string[], cwd = this.dir): string {
        try {
            return execFileSync('git', args, { cwd, env: this.env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, windowsHide: true });
        } catch (error) {
            const stderr = String((error as { stderr?: string }).stderr ?? '').trim().split('\n').slice(-3).join(' ');
            throw new Error(`git ${args[0]} failed${stderr ? `: ${stderr}` : ''}`);
        }
    }

    /** Clones on the first run, then fetches the base branch and every renovate/* branch. */
    sync(): void {
        const url = this.options.remoteOverride ?? cloneUrl(this.options.repoUrl);
        if (!fs.existsSync(path.join(this.dir, '.git'))) {
            fs.mkdirSync(path.dirname(this.dir), { recursive: true });
            // Blobless: history is fetched, file contents only when needed
            this.git(['clone', '--no-checkout', '--filter=blob:none', '--no-tags', url, this.dir], path.dirname(this.dir));
        } else {
            this.git(['remote', 'set-url', 'origin', url]);
        }
        this.git(['fetch', '--prune', '--no-tags', 'origin',
            `+refs/heads/${this.options.baseBranch}:refs/remotes/origin/${this.options.baseBranch}`,
            `+refs/heads/${RENOVATE_BRANCH_PREFIX}*:refs/remotes/origin/${RENOVATE_BRANCH_PREFIX}*`]);
        // Leftovers of an interrupted run
        this.git(['worktree', 'prune']);
    }

    baseRef(): string {
        return `origin/${this.options.baseBranch}`;
    }

    candidates(): Candidate[] {
        const output = this.git(['for-each-ref', '--format=%(refname:strip=3) %(objectname)', `refs/remotes/origin/${RENOVATE_BRANCH_PREFIX}`]);
        return output.split(/\r?\n/).filter(Boolean).map(line => {
            const [branch, sha] = line.split(' ');
            return { branch: branch!, sha: sha! };
        }).sort((a, b) => a.branch.localeCompare(b.branch));
    }

    /** Checks out a commit into its own folder (git worktree); remove it with removeWorktree(). */
    addWorktree(sha: string, folder: string): string {
        const target = path.resolve(this.options.root, 'worktrees', folder);
        if (fs.existsSync(target)) this.removeWorktree(target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        this.git(['worktree', 'add', '--force', '--detach', target, sha]);
        return target;
    }

    removeWorktree(target: string): void {
        try {
            this.git(['worktree', 'remove', '--force', target]);
        } catch {
            // node_modules can hold locks on Windows; delete what we can and let 'worktree prune' clean up
            fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
            try { this.git(['worktree', 'prune']); } catch { /* next sync prunes */ }
        }
    }
}

/** Folder-safe name for a branch, e.g. 'renovate/axios-1.x' -> 'renovate-axios-1.x'. */
export function safeName(branch: string): string {
    return branch.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}
