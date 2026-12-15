/**
 * Compares the baseline and candidate dependency graphs: direct changes (declared in package.json)
 * and transitive changes (everything else in the lockfile), with semver classification and the
 * dependency path that pulls each transitive package in.
 */
import { DependencyType, LockGraph, directDependencies } from './lockfile';

export type UpdateType = 'added' | 'removed' | 'range' | 'major' | 'minor' | 'patch' | 'prerelease' | 'unknown';

export interface Semver {
    major: number;
    minor: number;
    patch: number;
    prerelease: string;
}

export function parseSemver(value: string | null | undefined): Semver | null {
    const match = String(value ?? '').trim().match(/^[v=\s]*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
    if (!match) return null;
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? '' };
}

export function compareSemver(a: string, b: string): number {
    const x = parseSemver(a);
    const y = parseSemver(b);
    if (!x || !y) return a.localeCompare(b);
    return x.major - y.major || x.minor - y.minor || x.patch - y.patch ||
        // A release sorts after its prereleases
        (x.prerelease === y.prerelease ? 0 : !x.prerelease ? 1 : !y.prerelease ? -1 : x.prerelease.localeCompare(y.prerelease, undefined, { numeric: true }));
}

export function classifyUpdate(oldVersion: string | null, newVersion: string | null): UpdateType {
    if (!oldVersion && !newVersion) return 'unknown';
    if (!oldVersion) return 'added';
    if (!newVersion) return 'removed';
    if (oldVersion === newVersion) return 'range';
    const a = parseSemver(oldVersion);
    const b = parseSemver(newVersion);
    if (!a || !b) return 'unknown';
    if (a.major !== b.major) return 'major';
    if (a.minor !== b.minor) return 'minor';
    if (a.patch !== b.patch) return 'patch';
    return 'prerelease';
}

/**
 * Breaking according to semver: a major update, or a change that caret ranges treat as major
 * below 1.0 (0.x minor, 0.0.x patch), or a removed dependency.
 */
export function isSemverBreaking(oldVersion: string | null, newVersion: string | null): boolean {
    const type = classifyUpdate(oldVersion, newVersion);
    if (type === 'major' || type === 'removed') return true;
    const a = parseSemver(oldVersion);
    const b = parseSemver(newVersion);
    if (!a || !b || a.major !== 0 || b.major !== 0) return false;
    return a.minor !== b.minor || (a.minor === 0 && a.patch !== b.patch);
}

export interface DirectChange {
    name: string;
    dependencyType: DependencyType | 'unknown';
    oldRange: string | null;
    newRange: string | null;
    oldVersion: string | null;
    newVersion: string | null;
    updateType: UpdateType;
    semverBreaking: boolean;
}

export interface TransitiveChange {
    name: string;
    oldVersions: string[];
    newVersions: string[];
    /** Between the highest old and the highest new version */
    updateType: UpdateType;
    /** Shortest chain from a direct dependency, e.g. ['axios', 'follow-redirects'] (candidate graph; baseline for removals) */
    path: string[];
}

export interface LockfileDiff {
    direct: DirectChange[];
    transitive: TransitiveChange[];
}

/** Shortest path (by package names) from the project to every node of the graph. */
export function dependencyPaths(graph: LockGraph): Map<string, string[]> {
    const paths = new Map<string, string[]>();
    const queue: string[] = [];
    for (const name of directDependencies(graph.root).keys()) {
        const id = graph.resolve('', name);
        if (id && !paths.has(id)) {
            paths.set(id, [graph.nodes.get(id)!.name]);
            queue.push(id);
        }
    }
    for (let head = 0; head < queue.length; head++) {
        const id = queue[head]!;
        const node = graph.nodes.get(id)!;
        const path = paths.get(id)!;
        for (const name of Object.keys(node.dependencies)) {
            const child = graph.resolve(id, name);
            if (child && !paths.has(child)) {
                paths.set(child, [...path, graph.nodes.get(child)!.name]);
                queue.push(child);
            }
        }
    }
    return paths;
}

function versionsByName(graph: LockGraph): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    for (const node of graph.nodes.values()) {
        if (!result.has(node.name)) result.set(node.name, new Set());
        result.get(node.name)!.add(node.version);
    }
    return result;
}

function shortestPath(graph: LockGraph, paths: Map<string, string[]>, name: string, versions: string[]): string[] {
    let best: string[] | undefined;
    for (const node of graph.nodes.values()) {
        if (node.name !== name || !versions.includes(node.version)) continue;
        const path = paths.get(node.id);
        if (path && (!best || path.length < best.length)) best = path;
    }
    return best ?? [name];
}

export function diffLockGraphs(baseline: LockGraph, candidate: LockGraph): LockfileDiff {
    const before = directDependencies(baseline.root);
    const after = directDependencies(candidate.root);
    const names = [...new Set([...before.keys(), ...after.keys()])].sort();

    const versionOf = (graph: LockGraph, name: string) => {
        const id = graph.resolve('', name);
        return id ? graph.nodes.get(id)!.version : null;
    };

    const direct: DirectChange[] = [];
    for (const name of names) {
        const oldVersion = before.has(name) ? versionOf(baseline, name) : null;
        const newVersion = after.has(name) ? versionOf(candidate, name) : null;
        const oldRange = before.get(name)?.range ?? null;
        const newRange = after.get(name)?.range ?? null;
        if (oldVersion === newVersion && oldRange === newRange) continue;
        direct.push({
            name,
            dependencyType: after.get(name)?.type ?? before.get(name)?.type ?? 'unknown',
            oldRange, newRange, oldVersion, newVersion,
            updateType: classifyUpdate(oldVersion, newVersion),
            semverBreaking: isSemverBreaking(oldVersion, newVersion)
        });
    }

    const directNames = new Set(direct.map(d => d.name));
    const oldVersions = versionsByName(baseline);
    const newVersions = versionsByName(candidate);
    const candidatePaths = dependencyPaths(candidate);
    const baselinePaths = dependencyPaths(baseline);

    const transitive: TransitiveChange[] = [];
    for (const name of [...new Set([...oldVersions.keys(), ...newVersions.keys()])].sort()) {
        if (directNames.has(name)) continue;
        const was = [...(oldVersions.get(name) ?? [])].sort(compareSemver);
        const now = [...(newVersions.get(name) ?? [])].sort(compareSemver);
        if (was.join() === now.join()) continue;
        const added = now.filter(v => !was.includes(v));
        transitive.push({
            name,
            oldVersions: was,
            newVersions: now,
            updateType: classifyUpdate(was.at(-1) ?? null, now.at(-1) ?? null),
            path: added.length
                ? shortestPath(candidate, candidatePaths, name, added)
                : shortestPath(baseline, baselinePaths, name, was)
        });
    }

    return { direct, transitive };
}
