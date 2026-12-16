/**
 * Reads project files straight from git commits, so baseline and candidate can be analysed without
 * checking either out. git is run without a shell (git.exe on Windows), so refs and paths are safe.
 */
import { execFileSync } from 'child_process';
import { LOCKFILES, type PackageManager } from './lockfile';

const run = (cwd: string, args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, windowsHide: true });

/** Rejects option-like refs ('--foo') before they reach git. */
function assertRef(ref: string): void {
    if (!ref || ref.startsWith('-') || /[\s\0]/.test(ref)) throw new Error(`Invalid git ref: '${ref}'`);
}

/** Full commit SHA of 'ref', or null when it does not exist. */
export function resolveCommit(cwd: string, ref: string): string | null {
    assertRef(ref);
    try {
        return run(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim() || null;
    } catch {
        return null;
    }
}

export function mergeBase(cwd: string, a: string, b: string): string {
    assertRef(a);
    assertRef(b);
    try {
        return run(cwd, ['merge-base', a, b]).trim();
    } catch {
        throw new Error(`'${a}' and '${b}' have no common history. Fetch both branches fully (no shallow clone) and try again.`);
    }
}

/**
 * Of the lockfiles of 'among' (default: npm and Yarn), the one that entered the history of 'rev' first
 * ('yarn' for yarn.lock, 'npm' for package-lock.json, 'pnpm' for pnpm-lock.yaml), or null when one of
 * them is missing from the history or the earliest ones came in the same commit.
 */
export function firstCommittedLockfile(cwd: string, rev: string, among: PackageManager[] = ['npm', 'yarn']): PackageManager | null {
    assertRef(rev);
    const firstAdded = (file: string): number | null => {
        try {
            const times = run(cwd, ['log', '--diff-filter=A', '--format=%ct', rev, '--', file]).trim().split('\n').filter(Boolean);
            return times.length ? Number(times.at(-1)) : null;
        } catch {
            return null;
        }
    };
    const added = among.map(manager => ({ manager, time: firstAdded(LOCKFILES[manager]) }));
    if (added.length < 2 || added.some(a => a.time === null)) return null;
    added.sort((a, b) => a.time! - b.time!);
    return added[0]!.time === added[1]!.time ? null : added[0]!.manager;
}

/** File content at a commit, or null when the file does not exist there. */
export function readFileAt(cwd: string, sha: string, path: string): string | null {
    assertRef(sha);
    try {
        return run(cwd, ['show', `${sha}:${path}`]);
    } catch {
        return null;
    }
}

export interface GrepHit {
    file: string;
    line: number;
    text: string;
}

/**
 * Lines matching an extended regex in the tracked files of a commit.
 * Output format of 'git grep --null -n <sha>': '<sha>:<path>\0<line>\0<text>'.
 */
export function grepAt(cwd: string, sha: string, pattern: string, pathspecs: string[]): GrepHit[] {
    assertRef(sha);
    let output: string;
    try {
        output = run(cwd, ['grep', '-n', '-I', '--null', '-E', '-e', pattern, sha, '--', ...pathspecs]);
    } catch (error) {
        // Exit code 1 = no matches
        if ((error as { status?: number }).status === 1) return [];
        throw error;
    }
    const prefix = `${sha}:`;
    const hits: GrepHit[] = [];
    for (const record of output.split('\n')) {
        if (!record) continue;
        const [location, line, ...rest] = record.split('\0');
        if (!location || !line) continue;
        hits.push({
            file: location.startsWith(prefix) ? location.slice(prefix.length) : location,
            line: Number(line),
            text: rest.join('\0').replace(/\r$/, '')
        });
    }
    return hits;
}

/**
 * The development branch to compare against, with the same preference as 'check' and 'automate':
 * dev, develop, development, then the first branch starting with 'dev'. Remote-tracking branches
 * (origin/...) win over local ones, because Jenkins clones without local branches.
 */
export function resolveBaseRef(cwd: string, explicit?: string): string {
    const prefixes = ['origin/', ''];
    const names = explicit ? [explicit] : ['dev', 'develop', 'development'];
    for (const name of names) {
        for (const prefix of prefixes) {
            if (explicit && name.startsWith('origin/') && prefix) continue;
            const ref = `${prefix}${name}`;
            if (resolveCommit(cwd, ref)) return ref;
        }
    }
    if (explicit) throw new Error(`Branch '${explicit}' was not found locally or on origin. Fetch it first ('git fetch origin ${explicit}').`);

    const listed = run(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/dev*', 'refs/heads/dev*'])
        .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (listed[0]) return listed[0];
    throw new Error("No development branch found (dev, develop, development or dev*). Pass one with '--base <branch>'.");
}
