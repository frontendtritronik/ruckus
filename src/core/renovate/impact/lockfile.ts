/**
 * Reads package.json + lockfile into one dependency graph, for npm (lockfileVersion 2/3), Yarn v1 and
 * pnpm (lockfileVersion 6.0 and 9.0). Other package managers and formats fail with a clear "not supported" message.
 */
import { parse as parseYaml } from 'yaml';

export type PackageManager = 'npm' | 'yarn' | 'pnpm';

/** The lockfile each package manager writes */
export const LOCKFILES: Record<PackageManager, string> = { npm: 'package-lock.json', yarn: 'yarn.lock', pnpm: 'pnpm-lock.yaml' };

/** Display names, for logs and reports */
export const MANAGER_NAMES: Record<PackageManager, string> = { npm: 'npm', yarn: 'Yarn', pnpm: 'pnpm' };

const SUPPORTED = 'Ruckus supports npm, Yarn v1 and pnpm (8 or newer).';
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
    /** Unique id inside one graph: the install path (npm), 'name@version' (Yarn) or the lockfile key (pnpm) */
    id: string;
    name: string;
    version: string;
    /** name -> range (pnpm: the resolved reference), including optional and peer dependencies that are installed */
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

const MANAGERS: PackageManager[] = ['npm', 'yarn', 'pnpm'];

/** The package manager named in package.json's "packageManager" field ('pnpm@9.15.0' -> 'pnpm'), if any */
function declaredManager(packageJson: RootManifest): string {
    return (packageJson.packageManager ?? '').split('@')[0] ?? '';
}

function presentManagers(files: { hasPackageLock: boolean; hasYarnLock: boolean; hasPnpmLock?: boolean }): PackageManager[] {
    return MANAGERS.filter(m => m === 'npm' ? files.hasPackageLock : m === 'yarn' ? files.hasYarnLock : !!files.hasPnpmLock);
}

/** 'package-lock.json and yarn.lock', 'package-lock.json, yarn.lock and pnpm-lock.yaml' */
function listLockfiles(managers: PackageManager[]): string {
    const names = managers.map(m => LOCKFILES[m]);
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '';
}

function lockfilesExist(managers: PackageManager[]): string {
    return managers.length === 2 ? `Both ${listLockfiles(managers)} exist` : `${listLockfiles(managers)} all exist`;
}

/**
 * Picks the package manager from the lockfiles present. With more than one lockfile and no 'packageManager'
 * in package.json naming one of them, the one committed first wins (committedFirst, from git history): the
 * others are usually an accident, such as running npm once in a Yarn project.
 */
export function detectPackageManager(files: { packageJson: RootManifest; hasPackageLock: boolean; hasYarnLock: boolean; hasPnpmLock?: boolean; committedFirst?: PackageManager | null }): PackageManager {
    const { packageJson } = files;
    const declared = declaredManager(packageJson);
    if (declared === 'yarn' && /^yarn@(?!1\.)/.test(packageJson.packageManager ?? '')) {
        throw new UnsupportedLockfileError(`package.json declares '${packageJson.packageManager}'. ${SUPPORTED} Yarn 2 and newer are not supported.`);
    }
    const present = presentManagers(files);
    if (present.length > 1) {
        const named = present.find(m => m === declared);
        if (named) return named;
        if (files.committedFirst && present.includes(files.committedFirst)) return files.committedFirst;
        throw new UnsupportedLockfileError(`${lockfilesExist(present)}, and the history does not show which came first. Delete the ones you don't use, or set 'packageManager' in package.json.`);
    }
    if (present[0]) return present[0];
    throw new UnsupportedLockfileError(`No package-lock.json, yarn.lock or pnpm-lock.yaml found. ${SUPPORTED} The lockfile must be committed.`);
}

/** True when more than one lockfile exists and package.json does not say which manager to use */
export function needsLockfileChoice(packageJson: RootManifest, hasPackageLock: boolean, hasYarnLock: boolean, hasPnpmLock = false): boolean {
    const present = presentManagers({ hasPackageLock, hasYarnLock, hasPnpmLock });
    return present.length > 1 && !present.some(m => m === declaredManager(packageJson));
}

/** Explains a choice between lockfiles, for logs and reports. present: the lockfiles found (default: npm and Yarn) */
export function bothLockfilesNote(manager: PackageManager, present: PackageManager[] = ['npm', 'yarn']): string {
    const all = present.includes(manager) ? present : [...present, manager];
    const others = all.filter(m => m !== manager);
    return `${lockfilesExist(all)}; using ${MANAGER_NAMES[manager]} because ${LOCKFILES[manager]} was committed first. Delete ${listLockfiles(others)}, or set "packageManager" in package.json.`;
}

export interface ProjectLockfile {
    manager: PackageManager;
    /** Content of the lockfile that is used */
    lockText: string;
    /** Set when several lockfiles exist and one was picked */
    note?: string;
}

/**
 * Reads the lockfiles of a project and picks one, the same way everywhere (impact analysis, Trivy,
 * install/test/build and 'prepare'). read: file content or null; committedFirst: from git history,
 * only asked when several lockfiles exist.
 */
export function selectLockfile(packageJson: RootManifest, read: (file: string) => string | null, committedFirst: (present: PackageManager[]) => PackageManager | null): ProjectLockfile {
    const texts = Object.fromEntries(MANAGERS.map(m => [m, read(LOCKFILES[m])])) as Record<PackageManager, string | null>;
    const files = { hasPackageLock: texts.npm !== null, hasYarnLock: texts.yarn !== null, hasPnpmLock: texts.pnpm !== null };
    const choice = needsLockfileChoice(packageJson, files.hasPackageLock, files.hasYarnLock, files.hasPnpmLock);
    const manager = detectPackageManager({ packageJson, ...files, committedFirst: choice ? committedFirst(presentManagers(files)) : null });
    return { manager, lockText: texts[manager]!, ...(choice ? { note: bothLockfilesNote(manager, presentManagers(files)) } : {}) };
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
        throw new UnsupportedLockfileError(`yarn.lock was written by Yarn 2 or newer. ${SUPPORTED}`);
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

// ---------------------------------------------------------------- pnpm

type PnpmDependencyMap = Record<string, { specifier?: string; version?: string } | string>;
interface PnpmImporter { dependencies?: PnpmDependencyMap; devDependencies?: PnpmDependencyMap; optionalDependencies?: PnpmDependencyMap }
interface PnpmPackage { name?: string; version?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }

/** 'lockfileVersion' of a pnpm-lock.yaml ('9.0', '6.0', '5.4'), or null */
export function pnpmLockfileVersion(lockText: string): string | null {
    return lockText.match(/^lockfileVersion:\s*['"]?([\d.]+)['"]?\s*$/m)?.[1] ?? null;
}

function readPnpmLock(lockText: string): { major: number; lock: any } {
    let lock: any;
    try {
        // Failsafe schema: every value stays a string ('1.0' is a version, not the number 1)
        lock = parseYaml(lockText, { schema: 'failsafe' });
    } catch (error) {
        throw new Error(`pnpm-lock.yaml is not valid YAML: ${(error as Error).message}`);
    }
    const version = String(lock?.lockfileVersion ?? 'unknown');
    const major = Number.parseInt(version, 10);
    if (major === 6 || major === 9) return { major, lock };
    if (major < 6) throw new UnsupportedLockfileError(`pnpm-lock.yaml has lockfileVersion ${version} (pnpm 7 or older). ${SUPPORTED} Run 'pnpm install' with pnpm 8 or newer once and commit the upgraded lockfile.`);
    throw new UnsupportedLockfileError(`pnpm-lock.yaml has lockfileVersion ${version}, which this Ruckus version does not read yet (it reads 6.0 and 9.0). Update Ruckus.`);
}

/** '@scope/name@1.0.0(peer@2.0.0)' -> name '@scope/name', version '1.0.0' (the peer suffix is dropped) */
function splitPnpmKey(key: string): { name: string; version: string } {
    const plain = key.startsWith('/') ? key.slice(1) : key;
    const at = plain.indexOf('@', plain.startsWith('@') ? 1 : 0);
    if (at <= 0) return { name: plain, version: '' };
    const rest = plain.slice(at + 1);
    const peers = rest.indexOf('(');
    return { name: plain.slice(0, at), version: peers === -1 ? rest : rest.slice(0, peers) };
}

const pnpmRef = (value: PnpmDependencyMap[string] | undefined) => typeof value === 'string' ? value : value?.version;

/**
 * pnpm-lock.yaml (lockfileVersion 6.0 and 9.0) as a graph. The project is the root importer ('.'): in a
 * workspace, the other packages' dependencies are in the graph too (so they are compared and scanned),
 * but only the root package.json counts as "the project". Direct dependencies and their ranges come
 * from the lockfile, so updates Renovate makes in pnpm-workspace.yaml (catalogs, overrides) are seen too.
 */
export function parsePnpmLock(root: RootManifest, lockText: string): LockGraph {
    const { major, lock } = readPnpmLock(lockText);
    const importer: PnpmImporter = lock.importers?.['.'] ?? (major === 6 && !lock.importers ? lock : {});
    const catalogs: Record<string, Record<string, { specifier?: string }>> = lock.catalogs ?? {};

    const rootRefs = new Map<string, string>();
    const ranges = (deps: PnpmDependencyMap | undefined): Record<string, string> | undefined => {
        if (!deps) return undefined;
        const out: Record<string, string> = {};
        for (const [name, entry] of Object.entries(deps)) {
            const ref = pnpmRef(entry);
            if (ref !== undefined) rootRefs.set(name, ref);
            let range = typeof entry === 'string' ? entry : entry.specifier ?? entry.version ?? '';
            // 'catalog:' / 'catalog:name': the range is kept in pnpm-workspace.yaml, the lockfile copies it
            const catalog = range.match(/^catalog:(.*)$/);
            if (catalog) range = catalogs[catalog[1] || 'default']?.[name]?.specifier ?? range;
            out[name] = range;
        }
        return out;
    };
    const graphRoot: RootManifest = {
        ...root,
        dependencies: ranges(importer.dependencies),
        devDependencies: ranges(importer.devDependencies),
        optionalDependencies: ranges(importer.optionalDependencies)
    };

    const nodes = new Map<string, LockNode>();
    const packages: Record<string, PnpmPackage> = lock.packages ?? {};
    if (major >= 9) {
        for (const [key, snapshot] of Object.entries<PnpmPackage>(lock.snapshots ?? {})) {
            const { name, version } = splitPnpmKey(key);
            const info = packages[`${name}@${version}`];
            nodes.set(key, { id: key, name, version: info?.version ?? version, dependencies: { ...snapshot?.optionalDependencies, ...snapshot?.dependencies } });
        }
    } else {
        for (const [key, info] of Object.entries(packages)) {
            const parsed = splitPnpmKey(key);
            nodes.set(key, { id: key, name: info?.name ?? parsed.name, version: info?.version ?? parsed.version, dependencies: { ...info?.optionalDependencies, ...info?.dependencies } });
        }
    }

    const resolve = (fromId: string, name: string): string | undefined => {
        const ref = fromId === '' ? rootRefs.get(name) : nodes.get(fromId)?.dependencies[name];
        // link: = a package of the workspace, not an installed copy
        if (!ref || ref.startsWith('link:')) return undefined;
        // A version ('1.0.0(peer@2.0.0)'), or for aliases and non-registry packages the full key
        const keys = major >= 9 ? [`${name}@${ref}`, ref] : [`/${name}@${ref}`, ref, `/${ref}`];
        return keys.find(key => nodes.has(key));
    };

    return { manager: 'pnpm', root: graphRoot, nodes, resolve };
}

/**
 * The lockfile as Trivy should scan it. Trivy skips packages marked 'dev: true' in pnpm lockfiles before
 * 9.0, even with --include-dev-deps; development dependencies are scanned for npm and Yarn, so the flag is
 * cleared in the copy that is scanned. The lockfile in the repository is never changed.
 */
export function lockTextForScan(manager: PackageManager, lockText: string): string {
    if (manager !== 'pnpm' || Number.parseInt(pnpmLockfileVersion(lockText) ?? '', 10) >= 9) return lockText;
    return lockText.replace(/^(\s+)dev: true(\r?)$/gm, '$1dev: false$2');
}

export function parseLockGraph(manager: PackageManager, root: RootManifest, lockText: string): LockGraph {
    return manager === 'npm' ? parseNpmLock(root, lockText) : manager === 'yarn' ? parseYarnLock(root, lockText) : parsePnpmLock(root, lockText);
}
