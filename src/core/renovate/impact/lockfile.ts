/**
 * Reads package.json + lockfile into one dependency graph, for npm (lockfileVersion 2/3) and Yarn v1.
 * Other package managers and formats fail with a clear "not supported" message.
 */

export type PackageManager = 'npm' | 'yarn';
export type DependencyType = 'production' | 'development' | 'optional';

export interface RootManifest {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    resolutions?: Record<string, string>;
    scripts?: Record<string, string>;
    packageManager?: string;
}

export interface LockNode {
    /** Unique id inside one graph: the install path (npm) or 'name@version' (Yarn) */
    id: string;
    name: string;
    version: string;
    /** name -> range, including optional and peer dependencies that are installed */
    dependencies: Record<string, string>;
}

export interface LockGraph {
    manager: PackageManager;
    root: RootManifest;
    nodes: Map<string, LockNode>;
    /** Id of the node that 'name' resolves to when required from 'fromId' ('' = the project itself) */
    resolve(fromId: string, name: string): string | undefined;
}

export class UnsupportedLockfileError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UnsupportedLockfileError';
    }
}

export function directDependencies(root: RootManifest): Map<string, { type: DependencyType; range: string }> {
    const result = new Map<string, { type: DependencyType; range: string }>();
    const groups: [DependencyType, Record<string, string> | undefined][] = [
        ['production', root.dependencies],
        ['development', root.devDependencies],
        // optionalDependencies also appear in 'dependencies' in npm's view; the more specific type wins
        ['optional', root.optionalDependencies]
    ];
    for (const [type, deps] of groups) {
        for (const [name, range] of Object.entries(deps ?? {})) result.set(name, { type, range: String(range) });
    }
    return result;
}

/**
 * Picks the package manager from the lockfiles present. With both lockfiles and no 'packageManager' in
 * package.json, the one committed first wins (committedFirst, from git history): the other one is
 * usually an accident, such as running npm once in a Yarn project.
 */
export function detectPackageManager(files: { packageJson: RootManifest; hasPackageLock: boolean; hasYarnLock: boolean; committedFirst?: PackageManager | null }): PackageManager {
    const { packageJson, hasPackageLock, hasYarnLock } = files;
    const declared = (packageJson.packageManager ?? '').split('@')[0];
    if (declared === 'pnpm' || (declared === 'yarn' && /^yarn@(?!1\.)/.test(packageJson.packageManager ?? ''))) {
        throw new UnsupportedLockfileError(`package.json declares '${packageJson.packageManager}'. Ruckus supports npm and Yarn v1 only.`);
    }
    if (hasPackageLock && hasYarnLock) {
        if (declared === 'yarn') return 'yarn';
        if (declared === 'npm') return 'npm';
        if (files.committedFirst) return files.committedFirst;
        throw new UnsupportedLockfileError("Both package-lock.json and yarn.lock exist, and the history does not show which came first. Delete the one you don't use, or set 'packageManager' in package.json.");
    }
    if (hasYarnLock) return 'yarn';
    if (hasPackageLock) return 'npm';
    throw new UnsupportedLockfileError('No package-lock.json or yarn.lock found. Ruckus supports npm and Yarn v1 projects with a committed lockfile.');
}

/** True when both lockfiles exist and package.json does not say which manager to use */
export function needsLockfileChoice(packageJson: RootManifest, hasPackageLock: boolean, hasYarnLock: boolean): boolean {
    const declared = (packageJson.packageManager ?? '').split('@')[0];
    return hasPackageLock && hasYarnLock && declared !== 'npm' && declared !== 'yarn';
}

/** Explains a choice between two lockfiles, for logs and reports */
export function bothLockfilesNote(manager: PackageManager): string {
    const used = manager === 'yarn' ? 'yarn.lock' : 'package-lock.json';
    const other = manager === 'yarn' ? 'package-lock.json' : 'yarn.lock';
    return `Both package-lock.json and yarn.lock exist; using ${manager === 'yarn' ? 'Yarn' : 'npm'} because ${used} was committed first. Delete ${other}, or set "packageManager" in package.json.`;
}

// ---------------------------------------------------------------- npm

function npmNameFromPath(path: string): string {
    const index = path.lastIndexOf('node_modules/');
    if (index === -1) return '';
    const rest = path.slice(index + 'node_modules/'.length).split('/');
    return rest[0]?.startsWith('@') ? `${rest[0]}/${rest[1]}` : (rest[0] ?? '');
}

export function parseNpmLock(root: RootManifest, lockText: string): LockGraph {
    let lock: any;
    try {
        lock = JSON.parse(lockText);
    } catch (error) {
        throw new Error(`package-lock.json is not valid JSON: ${(error as Error).message}`);
    }
    const version = Number(lock?.lockfileVersion);
    if (!lock?.packages || version < 2) {
        throw new UnsupportedLockfileError(`package-lock.json has lockfileVersion ${lock?.lockfileVersion ?? 'unknown'}. Run 'npm install' with npm 7 or newer once and commit the upgraded lockfile.`);
    }

    const nodes = new Map<string, LockNode>();
    const links = new Map<string, string>();
    for (const [path, entry] of Object.entries<any>(lock.packages)) {
        if (path === '') continue;
        if (entry?.link && typeof entry.resolved === 'string') {
            links.set(path, entry.resolved);
            continue;
        }
        // Bundled packages ship inside their parent's tarball; npm versions disagree on whether to list them
        if (!entry?.version || entry.inBundle) continue;
        nodes.set(path, {
            id: path,
            name: entry.name ?? npmNameFromPath(path),
            version: String(entry.version),
            dependencies: { ...entry.peerDependencies, ...entry.optionalDependencies, ...entry.dependencies }
        });
    }

    const resolve = (fromId: string, name: string): string | undefined => {
        let base = fromId;
        for (;;) {
            const key = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
            const link = links.get(key);
            if (link !== undefined && nodes.has(link)) return link;
            if (nodes.has(key)) return key;
            if (!base) return undefined;
            const cut = base.lastIndexOf('/node_modules/');
            base = cut === -1 ? '' : base.slice(0, cut);
        }
    };

    return { manager: 'npm', root, nodes, resolve };
}

// ---------------------------------------------------------------- Yarn v1

/** Reads one quoted ("...") or bare token starting at 'start'. */
function readToken(line: string, start: number): { value: string; end: number } {
    if (line[start] === '"') {
        let i = start + 1;
        let value = '';
        while (i < line.length && line[i] !== '"') {
            if (line[i] === '\\' && i + 1 < line.length) i++;
            value += line[i];
            i++;
        }
        return { value, end: i + 1 };
    }
    let i = start;
    while (i < line.length && line[i] !== ' ' && line[i] !== ',') i++;
    return { value: line.slice(start, i), end: i };
}

export interface YarnEntry {
    selectors: string[];
    version: string;
    dependencies: Record<string, string>;
}

/** Parses the Yarn v1 lockfile format (not YAML; Yarn 2+ "Berry" lockfiles are rejected). */
export function parseYarnLockText(text: string): YarnEntry[] {
    if (/^__metadata:/m.test(text)) {
        throw new UnsupportedLockfileError('yarn.lock was written by Yarn 2 or newer. Ruckus supports npm and Yarn v1 only.');
    }
    const entries: YarnEntry[] = [];
    let current: YarnEntry | null = null;
    let section: 'dependencies' | 'optionalDependencies' | null = null;

    const lines = text.split(/\r?\n/);
    for (let n = 0; n < lines.length; n++) {
        const raw = lines[n] ?? '';
        if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
        const indent = raw.length - raw.trimStart().length;
        const line = raw.trim();

        if (indent === 0) {
            if (!line.endsWith(':')) throw new Error(`yarn.lock line ${n + 1}: expected an entry header`);
            const header = line.slice(0, -1);
            const selectors: string[] = [];
            let i = 0;
            while (i < header.length) {
                const token = readToken(header, i);
                if (token.value) selectors.push(token.value);
                i = token.end;
                while (header[i] === ',' || header[i] === ' ') i++;
            }
            current = { selectors, version: '', dependencies: {} };
            entries.push(current);
            section = null;
            continue;
        }
        if (!current) throw new Error(`yarn.lock line ${n + 1}: field outside an entry`);

        if (indent <= 2) {
            section = null;
            if (line.endsWith(':')) {
                const name = line.slice(0, -1);
                section = name === 'dependencies' || name === 'optionalDependencies' ? name : null;
                continue;
            }
            const key = readToken(line, 0);
            const value = readToken(line, key.end + 1);
            if (key.value === 'version') current.version = value.value;
            continue;
        }

        if (section) {
            const key = readToken(line, 0);
            const value = readToken(line, key.end + 1);
            current.dependencies[key.value] = value.value;
        }
    }

    for (const entry of entries) {
        if (!entry.version) throw new Error(`yarn.lock entry '${entry.selectors[0]}' has no version`);
    }
    return entries;
}

/** 'name@range' -> name, handling scoped packages ('@scope/name@range'). */
export function selectorName(selector: string): string {
    const at = selector.indexOf('@', selector.startsWith('@') ? 1 : 0);
    return at === -1 ? selector : selector.slice(0, at);
}

export function parseYarnLock(root: RootManifest, lockText: string): LockGraph {
    const nodes = new Map<string, LockNode>();
    const bySelector = new Map<string, string>();
    for (const entry of parseYarnLockText(lockText)) {
        const name = selectorName(entry.selectors[0] ?? '');
        const id = `${name}@${entry.version}`;
        if (!nodes.has(id)) nodes.set(id, { id, name, version: entry.version, dependencies: entry.dependencies });
        for (const selector of entry.selectors) bySelector.set(selector, id);
    }

    const rootRanges = new Map([...directDependencies(root)].map(([name, d]) => [name, d.range]));

    const resolve = (fromId: string, name: string): string | undefined => {
        const range = fromId === '' ? rootRanges.get(name) : nodes.get(fromId)?.dependencies[name];
        if (range !== undefined) {
            const found = bySelector.get(`${name}@${range}`);
            if (found) return found;
        }
        const resolution = root.resolutions?.[name];
        if (resolution !== undefined) return bySelector.get(`${name}@${resolution}`);
        return undefined;
    };

    return { manager: 'yarn', root, nodes, resolve };
}

export function parseLockGraph(manager: PackageManager, root: RootManifest, lockText: string): LockGraph {
    return manager === 'npm' ? parseNpmLock(root, lockText) : parseYarnLock(root, lockText);
}
