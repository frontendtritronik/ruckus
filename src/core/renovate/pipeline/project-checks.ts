/**
 * Checks of the project itself that 'ruckus renovate prepare' runs in the Jenkins workspace (a checkout of
 * the development branch): which package manager the checks will use, and dependencies that can only be
 * fetched over SSH, which a Jenkins agent usually cannot do.
 */
import * as fs from 'fs';
import * as path from 'path';
import { firstCommittedLockfile, readFileAt } from '../impact/git-source';
import { LOCKFILES, PackageManager, ProjectLockfile, RootManifest, parseLockGraph, pnpmLockfileVersion, selectLockfile } from '../impact/lockfile';

export interface SshDependency {
    name: string;
    url: string;
    /** Where it was found */
    file: 'package.json' | 'yarn.lock' | 'package-lock.json' | 'pnpm-lock.yaml';
}

const SSH_URL = /^(?:git\+ssh:\/\/|ssh:\/\/|git@[\w.-]+:)/;
/** npm downloads dependencies on these hosts over HTTPS even when the lockfile says git+ssh (verified for GitHub) */
const NPM_HTTPS_HOSTS = /^(?:git\+ssh:\/\/|ssh:\/\/)?git@(?:github\.com|gitlab\.com|bitbucket\.org)[:/]/;

const DEPENDENCY_GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** Name from a yarn.lock entry header, e.g. '"@scope/pkg@git+ssh://...", @scope/pkg@^1.0.0:' -> '@scope/pkg' */
function yarnEntryName(header: string): string {
    const first = header.replace(/:$/, '').split(',')[0]!.trim().replace(/^"|"$/g, '');
    const at = first.indexOf('@', first.startsWith('@') ? 1 : 0);
    return at > 0 ? first.slice(0, at) : first;
}

/** Name from a pnpm-lock.yaml package key: '/@scope/pkg@1.0.0', 'pkg@git+ssh://…', 'gitea.example/team/pkg/abc123' */
function pnpmEntryName(key: string): string {
    const plain = key.replace(/^\//, '');
    const at = plain.indexOf('@', plain.startsWith('@') ? 1 : 0);
    return at > 0 ? plain.slice(0, at) : plain;
}

/** Dependencies the package manager can only fetch over SSH */
export function sshDependencies(manager: PackageManager, manifest: RootManifest, lockText: string): SshDependency[] {
    // npm and pnpm fetch GitHub, GitLab and Bitbucket repositories as HTTPS tarballs (verified for GitHub)
    const fetchesOverSsh = (url: string) => SSH_URL.test(url) && (manager === 'yarn' || !NPM_HTTPS_HOSTS.test(url));
    const found = new Map<string, SshDependency>();
    const add = (dependency: SshDependency) => {
        const key = `${dependency.name}|${dependency.url}`;
        if (!found.has(key)) found.set(key, dependency);
    };

    for (const group of DEPENDENCY_GROUPS) {
        for (const [name, spec] of Object.entries((manifest as Record<string, Record<string, string> | undefined>)[group] ?? {})) {
            if (typeof spec === 'string' && fetchesOverSsh(spec)) add({ name, url: spec, file: 'package.json' });
        }
    }

    if (manager === 'pnpm') {
        // 'resolution: {commit: …, repo: git+ssh://…, type: git}' (or a tarball address) under the package's key
        let current = '';
        for (const line of lockText.split(/\r?\n/)) {
            const key = line.match(/^ {2}(['"]?)(.+?)\1:\s*(\{\})?\s*$/);
            if (key) current = key[2]!;
            for (const match of line.matchAll(/\b(?:repo|tarball):\s*['"]?([^,}\s'"]+)/g)) {
                if (fetchesOverSsh(match[1]!)) add({ name: pnpmEntryName(current), url: match[1]!, file: 'pnpm-lock.yaml' });
            }
        }
    } else if (manager === 'yarn') {
        for (const block of lockText.split(/\r?\n(?=\S)/)) {
            const resolved = block.match(/^\s+resolved\s+"?([^"\s]+)"?/m)?.[1];
            if (resolved && !block.startsWith('#') && fetchesOverSsh(resolved)) add({ name: yarnEntryName(block.split(/\r?\n/)[0]!), url: resolved, file: 'yarn.lock' });
        }
    } else {
        try {
            const lock = JSON.parse(lockText) as { packages?: Record<string, { resolved?: string }>; dependencies?: Record<string, { resolved?: string; version?: string }> };
            for (const [key, entry] of Object.entries(lock.packages ?? {})) {
                if (entry.resolved && fetchesOverSsh(entry.resolved)) add({ name: key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length), url: entry.resolved, file: 'package-lock.json' });
            }
            for (const [name, entry] of Object.entries(lock.dependencies ?? {})) {
                const url = entry.resolved ?? entry.version ?? '';
                if (fetchesOverSsh(url)) add({ name, url, file: 'package-lock.json' });
            }
        } catch {
            // An unreadable lockfile is reported by the checks themselves
        }
    }
    return [...found.values()];
}

/** Credentials never belong in a log: git@host:path and ssh://user@host keep only the user name 'git' */
function displayUrl(url: string): string {
    return url.replace(/^((?:git\+)?ssh:\/\/)[^@/]+@/, '$1git@').replace(/#.*$/, '');
}

export type ProjectCheckRow = { level: 'info' | 'warning'; name: string; detail: string };

/** The project's package.json and the lockfile the checks use */
export interface ProjectFiles {
    manifest: RootManifest;
    lockfile: ProjectLockfile;
    /** pnpm-workspace.yaml exists */
    pnpmWorkspace: boolean;
}

export interface ProjectCheck {
    rows: ProjectCheckRow[];
    /** null when there is no package.json or no usable lockfile */
    project: ProjectFiles | null;
}

const readDir = (dir: string) => (file: string) => {
    const full = path.join(dir, file);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : null;
};

/** Rows for 'prepare' about the project in 'dir' (a checkout); empty when it has no package.json */
export function checkProject(dir: string): ProjectCheckRow[] {
    return inspectProject(dir).rows;
}

/** The same rows for a commit of a clone without a checkout ('check' reads its own clone of the development branch) */
export function checkProjectAt(cwd: string, ref: string): ProjectCheckRow[] {
    return inspectProjectAt(cwd, ref).rows;
}

/** Rows and the project files of a checkout (Jenkins: the workspace) */
export function inspectProject(dir: string): ProjectCheck {
    return projectCheck(readDir(dir), present => firstCommittedLockfile(dir, 'HEAD', present));
}

/** Rows and the project files of a commit of a clone without a checkout */
export function inspectProjectAt(cwd: string, ref: string): ProjectCheck {
    return projectCheck(file => readFileAt(cwd, ref, file), present => firstCommittedLockfile(cwd, ref, present));
}

const MANAGER_LABEL: Record<PackageManager, string> = { npm: 'npm (package-lock.json)', yarn: 'Yarn v1 (yarn.lock)', pnpm: 'pnpm (pnpm-lock.yaml)' };
const INSTALL_COMMAND: Record<PackageManager, string> = { npm: 'npm ci', yarn: 'yarn install', pnpm: 'pnpm install' };
const ADD_COMMAND: Record<PackageManager, string> = { npm: 'npm install -D', yarn: 'yarn add -D', pnpm: 'pnpm add -D' };

function projectCheck(read: (file: string) => string | null, committedFirst: (present: PackageManager[]) => PackageManager | null): ProjectCheck {
    const manifestText = read('package.json');
    if (manifestText === null) return { rows: [], project: null };
    let manifest: RootManifest;
    try {
        manifest = JSON.parse(manifestText);
    } catch (error) {
        return { rows: [{ level: 'warning', name: 'Project', detail: `package.json is not valid JSON: ${(error as Error).message}` }], project: null };
    }

    let lockfile: ProjectLockfile;
    try {
        lockfile = selectLockfile(manifest, read, committedFirst);
        // A pnpm lockfile Ruckus cannot read (pnpm 7 and older) is reported here instead of on every branch
        if (lockfile.manager === 'pnpm') parseLockGraph(lockfile.manager, manifest, lockfile.lockText);
    } catch (error) {
        return { rows: [{ level: 'warning', name: 'Project', detail: `${(error as Error).message} Until then every branch reports "check could not run".` }], project: null };
    }
    const { manager } = lockfile;
    const pnpmWorkspace = manager === 'pnpm' && read('pnpm-workspace.yaml') !== null;

    const version = manager === 'pnpm' ? `, lockfile ${pnpmLockfileVersion(lockfile.lockText)}` : '';
    const label = manager === 'pnpm' ? `pnpm (pnpm-lock.yaml${version})` : MANAGER_LABEL[manager];
    const rows: ProjectCheckRow[] = [lockfile.note
        ? { level: 'warning', name: 'Project', detail: `${label}. ${lockfile.note}` }
        : { level: 'info', name: 'Project', detail: label }];
    if (pnpmWorkspace) {
        rows.push({ level: 'info', name: 'Workspace', detail: 'pnpm workspace: every package is installed, scanned and compared; the impact report treats the root package.json as the project.' });
    }

    const ssh = sshDependencies(manager, manifest, lockfile.lockText);
    if (ssh.length) {
        const list = ssh.map(d => `${d.name} (${displayUrl(d.url)}, in ${d.file})`).join('; ');
        rows.push({
            level: 'warning',
            name: 'SSH deps',
            detail: `${ssh.length} dependenc${ssh.length === 1 ? 'y is' : 'ies are'} fetched over SSH: ${list}. Jenkins agents usually have no SSH key for these hosts, so '${INSTALL_COMMAND[manager]}' fails on every branch`
                + `${manager === 'npm' ? '' : ` and Renovate cannot update ${LOCKFILES[manager]}`}. Change ${ssh.length === 1 ? 'it' : 'them'} to an HTTPS address and commit the lockfile, `
                + `for example ${ADD_COMMAND[manager]} "git+https://github.com/owner/repo.git#ref" for a GitHub repository.`
        });
    }
    return { rows, project: { manifest, lockfile, pnpmWorkspace } };
}
