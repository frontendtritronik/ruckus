/**
 * Checks of the project itself that 'ruckus renovate prepare' runs in the Jenkins workspace (a checkout of
 * the development branch): which package manager the checks will use, and dependencies that can only be
 * fetched over SSH, which a Jenkins agent usually cannot do.
 */
import * as fs from 'fs';
import * as path from 'path';
import { firstCommittedLockfile, readFileAt } from '../impact/git-source';
import { PackageManager, RootManifest, bothLockfilesNote, detectPackageManager, needsLockfileChoice } from '../impact/lockfile';

export interface SshDependency {
    name: string;
    url: string;
    /** Where it was found */
    file: 'package.json' | 'yarn.lock' | 'package-lock.json';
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

/** Dependencies the package manager can only fetch over SSH */
export function sshDependencies(manager: PackageManager, manifest: RootManifest, lockText: string): SshDependency[] {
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

    if (manager === 'yarn') {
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

/** Rows for 'prepare' about the project in 'dir' (a checkout); empty when it has no package.json */
export function checkProject(dir: string): ProjectCheckRow[] {
    const read = (file: string) => {
        const full = path.join(dir, file);
        return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : null;
    };
    return projectRows(read, () => firstCommittedLockfile(dir, 'HEAD'));
}

/** The same rows for a commit of a clone without a checkout ('check' reads its own clone of the development branch) */
export function checkProjectAt(cwd: string, ref: string): ProjectCheckRow[] {
    return projectRows(file => readFileAt(cwd, ref, file), () => firstCommittedLockfile(cwd, ref));
}

function projectRows(read: (file: string) => string | null, committedFirst: () => PackageManager | null): ProjectCheckRow[] {
    const manifestText = read('package.json');
    if (manifestText === null) return [];
    let manifest: RootManifest;
    try {
        manifest = JSON.parse(manifestText);
    } catch (error) {
        return [{ level: 'warning', name: 'Project', detail: `package.json is not valid JSON: ${(error as Error).message}` }];
    }

    const packageLock = read('package-lock.json');
    const yarnLock = read('yarn.lock');
    const hasPackageLock = packageLock !== null;
    const hasYarnLock = yarnLock !== null;
    const choice = needsLockfileChoice(manifest, hasPackageLock, hasYarnLock);
    let manager: PackageManager;
    try {
        manager = detectPackageManager({ packageJson: manifest, hasPackageLock, hasYarnLock, committedFirst: choice ? committedFirst() : null });
    } catch (error) {
        return [{ level: 'warning', name: 'Project', detail: `${(error as Error).message} Until then every branch reports "check could not run".` }];
    }

    const label = manager === 'yarn' ? 'Yarn v1 (yarn.lock)' : 'npm (package-lock.json)';
    const rows: ProjectCheckRow[] = [choice
        ? { level: 'warning', name: 'Project', detail: `${label}. ${bothLockfilesNote(manager)}` }
        : { level: 'info', name: 'Project', detail: label }];

    const ssh = sshDependencies(manager, manifest, (manager === 'yarn' ? yarnLock : packageLock)!);
    if (ssh.length) {
        const install = manager === 'yarn' ? 'yarn install' : 'npm ci';
        const list = ssh.map(d => `${d.name} (${displayUrl(d.url)}, in ${d.file})`).join('; ');
        rows.push({
            level: 'warning',
            name: 'SSH deps',
            detail: `${ssh.length} dependenc${ssh.length === 1 ? 'y is' : 'ies are'} fetched over SSH: ${list}. Jenkins agents usually have no SSH key for these hosts, so '${install}' fails on every branch`
                + `${manager === 'yarn' ? ' and Renovate cannot update yarn.lock' : ''}. Change ${ssh.length === 1 ? 'it' : 'them'} to an HTTPS address and commit the lockfile, `
                + `for example ${manager === 'yarn' ? 'yarn add -D "git+https://github.com/owner/repo.git#ref"' : 'npm install -D "git+https://github.com/owner/repo.git#ref"'} for a GitHub repository.`
        });
    }
    return rows;
}
