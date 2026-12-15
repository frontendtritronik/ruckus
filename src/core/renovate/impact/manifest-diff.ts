/**
 * Loads the published package.json of the old and new version from the npm registry and reports the
 * fields that commonly break consumers: engines, peerDependencies, exports, main, module, types,
 * plus deprecation.
 *
 * Uses 'npm view' (not a direct HTTP call) so the agent's .npmrc applies: company registries,
 * proxies and registry auth work the same way they do for 'npm ci'.
 */
import { exec, execFile } from 'child_process';
import { satisfies } from './semver-range';

export interface PackageManifest {
    name?: string;
    version?: string;
    engines?: unknown;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    exports?: unknown;
    main?: unknown;
    module?: unknown;
    types?: unknown;
    typings?: unknown;
    deprecated?: string;
    bin?: string | Record<string, string>;
    repository?: string | { url?: string; directory?: string };
    homepage?: string;
}

export type ManifestField = 'engines' | 'peerDependencies' | 'exports' | 'main' | 'module' | 'types';

export interface ManifestSignal {
    field: ManifestField | 'deprecated';
    label: string;
    /** true when the change can break the project and someone should look; false = informational */
    needsReview: boolean;
    before?: unknown;
    after?: unknown;
}

export interface SignalContext {
    /** Version of a package installed in the candidate (top level), or null */
    installedVersion(name: string): string | null;
    /** Node.js version the pipeline runs on, e.g. process.versions.node */
    nodeVersion: string;
}

export type ManifestFetcher = (name: string, version: string) => Promise<PackageManifest>;

const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const VERSION = /^[0-9A-Za-z.+-]+$/;

/** Validated before reaching the command line, so nothing here can be interpreted by a shell. */
export function isSafePackageSpec(name: string, version: string): boolean {
    return NAME.test(name) && VERSION.test(version);
}

export function npmViewFetcher(options: { cwd?: string; timeoutMs?: number } = {}): ManifestFetcher {
    return (name, version) => new Promise((resolve, reject) => {
        if (!isSafePackageSpec(name, version)) {
            reject(new Error(`Not a registry package version: ${name}@${version}`));
            return;
        }
        const execOptions = {
            cwd: options.cwd,
            timeout: options.timeoutMs ?? 30_000,
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, npm_config_loglevel: 'error', npm_config_update_notifier: 'false' },
            windowsHide: true
        };
        const callback = (error: Error | null, stdout: string) => {
            if (error) {
                reject(new Error(String(error.message).split('\n')[0]));
                return;
            }
            try {
                const parsed = JSON.parse(stdout);
                const manifest = Array.isArray(parsed) ? parsed.at(-1) : parsed;
                if (!manifest || typeof manifest !== 'object') throw new Error('empty response');
                resolve(manifest);
            } catch (e) {
                reject(new Error(`Unexpected 'npm view' output for ${name}@${version}: ${(e as Error).message}`));
            }
        };
        if (process.platform === 'win32') {
            // npm is npm.cmd on Windows, which needs a shell. One command string (not shell + args, which
            // Node deprecates); safe because name and version were validated above.
            exec(`npm view ${name}@${version} --json`, execOptions, callback);
        } else {
            execFile('npm', ['view', `${name}@${version}`, '--json'], execOptions, callback);
        }
    });
}

function stable(value: unknown): unknown {
    if (value === undefined || value === null) return null;
    if (Array.isArray(value)) return value.map(stable);
    if (typeof value === 'object') {
        return Object.fromEntries(Object.keys(value as object).sort().map(k => [k, stable((value as Record<string, unknown>)[k])]));
    }
    return value;
}

const differs = (a: unknown, b: unknown) => JSON.stringify(stable(a)) !== JSON.stringify(stable(b));

/** Subpaths a package exposes through 'exports' ('.' for the root), or null without an exports field. */
export function exportSubpaths(exports: unknown): Set<string> | null {
    if (exports === undefined || exports === null) return null;
    if (typeof exports === 'string' || Array.isArray(exports)) return new Set(['.']);
    const keys = Object.keys(exports as object);
    // Only conditions ({ import, require, types, ... }) means a root-only package
    return new Set(keys.some(k => k.startsWith('.')) ? keys.filter(k => k.startsWith('.')) : ['.']);
}

const mentionsTypes = (value: unknown) => JSON.stringify(value ?? null).includes('"types"');

export function manifestSignals(before: PackageManifest | null, after: PackageManifest | null, context: SignalContext): ManifestSignal[] {
    const signals: ManifestSignal[] = [];
    if (before && after) {
        // peerDependencies: only an unmet requirement matters; ranges move with every release in monorepos
        const peersBefore = before.peerDependencies ?? {};
        const peersAfter = after.peerDependencies ?? {};
        if (differs(peersBefore, peersAfter)) {
            const problems: string[] = [];
            for (const [peer, range] of Object.entries(peersAfter)) {
                if (peersBefore[peer] === range) continue;
                const installed = context.installedVersion(peer);
                const optional = after.peerDependenciesMeta?.[peer]?.optional === true;
                if (!installed) {
                    if (!optional && !(peer in peersBefore)) problems.push(`new required peer '${peer}@${range}' is not installed`);
                    continue;
                }
                if (satisfies(installed, range) === false) problems.push(`'${peer}' ${installed} is installed but ${range} is required`);
            }
            signals.push(problems.length
                ? { field: 'peerDependencies', label: `Peer dependency requirement not met: ${problems.join('; ')}`, needsReview: true, before: peersBefore, after: peersAfter }
                : { field: 'peerDependencies', label: 'Peer dependency ranges changed; the installed versions still satisfy them', needsReview: false, before: peersBefore, after: peersAfter });
        }

        // exports: removing a subpath (or adding 'exports' at all, which blocks deep imports) can break imports
        const exportsBefore = exportSubpaths(before.exports);
        const exportsAfter = exportSubpaths(after.exports);
        if (differs(before.exports, after.exports)) {
            if (!exportsBefore && exportsAfter) {
                signals.push({ field: 'exports', label: "The package now defines 'exports': imports of files that are not exported stop working", needsReview: true, before: null, after: [...exportsAfter] });
            } else if (exportsBefore && !exportsAfter) {
                signals.push({ field: 'exports', label: "The package removed its 'exports' map", needsReview: true, before: [...exportsBefore], after: null });
            } else if (exportsBefore && exportsAfter) {
                const removed = [...exportsBefore].filter(k => !exportsAfter.has(k));
                const added = [...exportsAfter].filter(k => !exportsBefore.has(k));
                signals.push(removed.length
                    ? { field: 'exports', label: `Export subpaths removed: ${removed.join(', ')}`, needsReview: true, before: removed, after: null }
                    : { field: 'exports', label: added.length ? `Export subpaths added: ${added.join(', ')}` : 'Export targets changed (same subpaths)', needsReview: false, before: [...exportsBefore], after: [...exportsAfter] });
            }
        }

        for (const field of ['main', 'module'] as const) {
            if (differs(before[field], after[field])) {
                const removed = after[field] === undefined && !after.exports;
                signals.push({ field, label: removed ? `'${field}' entry point removed` : `'${field}' entry point changed`, needsReview: removed, before: before[field] ?? null, after: after[field] ?? null });
            }
        }

        const typesBefore = before.types ?? before.typings;
        const typesAfter = after.types ?? after.typings;
        if (differs(typesBefore, typesAfter)) {
            const removed = typesAfter === undefined && !mentionsTypes(after.exports);
            signals.push({ field: 'types', label: removed ? 'TypeScript declarations removed' : 'TypeScript declaration entry point changed', needsReview: removed, before: typesBefore ?? null, after: typesAfter ?? null });
        }

        // engines.node: a problem only when it excludes the Node.js version this pipeline runs on
        const engines = (e: unknown) => (e && typeof e === 'object' ? (e as Record<string, string>).node : undefined);
        if (differs(before.engines, after.engines)) {
            const range = engines(after.engines);
            const unmet = typeof range === 'string' && satisfies(context.nodeVersion, range) === false;
            signals.push({
                field: 'engines',
                label: unmet ? `Requires Node.js ${range}, but the pipeline runs ${context.nodeVersion}` : 'Engine requirements changed; the current Node.js version still satisfies them',
                needsReview: unmet,
                before: before.engines ?? null,
                after: after.engines ?? null
            });
        }
    }
    if (after?.deprecated) signals.push({ field: 'deprecated', label: `The new version is deprecated: ${after.deprecated}`, needsReview: true });
    return signals;
}

export function repositoryUrl(manifest: PackageManifest | null): string | null {
    const repo = manifest?.repository;
    const raw = typeof repo === 'string' ? repo : repo?.url;
    if (!raw) return null;
    let url = raw.trim()
        .replace(/^git\+/, '')
        .replace(/^git:\/\//, 'https://')
        .replace(/^ssh:\/\/git@/, 'https://')
        .replace(/^git@([^:]+):/, 'https://$1/')
        .replace(/\.git$/, '')
        .replace(/#.*$/, '');
    // npm shorthand: 'github:user/repo', 'gitlab:user/repo' or plain 'user/repo'
    const shorthand = url.match(/^(?:(github|gitlab|bitbucket):)?([\w.-]+\/[\w.-]+)$/);
    if (shorthand) url = `https://${shorthand[1] ?? 'github'}.${shorthand[1] === 'bitbucket' ? 'org' : 'com'}/${shorthand[2]}`;
    return /^https?:\/\//.test(url) ? url : null;
}

/** Executable names a package installs, used to find it in package.json scripts. */
export function binNames(name: string, manifest: PackageManifest | null): string[] {
    const bin = manifest?.bin;
    if (typeof bin === 'string') return [name.split('/').at(-1)!];
    if (bin && typeof bin === 'object') return Object.keys(bin);
    return [];
}

/** Runs 'tasks' with at most 'limit' in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await task(items[index]!);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}
