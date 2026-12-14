/**
 * Gate 1 orchestration: baseline vs candidate commit -> ImpactReport.
 * Everything is read from git, so neither commit needs to be checked out.
 */
import { diffLockGraphs } from './lockfile-diff';
import { PackageManager, RootManifest, UnsupportedLockfileError, bothLockfilesNote, detectPackageManager, needsLockfileChoice, parseLockGraph } from './lockfile';
import { ManifestFetcher, PackageManifest, binNames, manifestSignals, mapLimit, repositoryUrl } from './manifest-diff';
import { IMPORT_GREP_PATTERN, SOURCE_PATHSPECS, importReferences, scriptReferences } from './source-usage';
import { grepAt, readFileAt, firstCommittedLockfile } from './git-source';
import { ImpactReport, assessDependency, impactFindings, overallStatus } from './impact-report';
import { findSymbolUsages } from './symbol-usage';
import { GitHubReleaseSource } from '../release/github-releases';
import { ReleaseEvidence, collectReleaseEvidence } from '../release/release-evidence';

export interface ProjectAtCommit {
    manager: PackageManager;
    manifest: RootManifest;
    lockText: string;
    /** Set when both lockfiles exist and one was picked */
    note?: string;
}

export function readProjectAt(cwd: string, sha: string): ProjectAtCommit {
    const packageText = readFileAt(cwd, sha, 'package.json');
    if (packageText === null) throw new UnsupportedLockfileError(`No package.json at the repository root in commit ${sha.slice(0, 7)}.`);
    let manifest: RootManifest;
    try {
        manifest = JSON.parse(packageText);
    } catch (error) {
        throw new Error(`package.json in commit ${sha.slice(0, 7)} is not valid JSON: ${(error as Error).message}`);
    }
    const packageLock = readFileAt(cwd, sha, 'package-lock.json');
    const yarnLock = readFileAt(cwd, sha, 'yarn.lock');
    const choice = needsLockfileChoice(manifest, packageLock !== null, yarnLock !== null);
    const manager = detectPackageManager({ packageJson: manifest, hasPackageLock: packageLock !== null, hasYarnLock: yarnLock !== null, committedFirst: choice ? firstCommittedLockfile(cwd, sha) : null });
    return { manager, manifest, lockText: (manager === 'npm' ? packageLock : yarnLock)!, ...(choice ? { note: bothLockfilesNote(manager) } : {}) };
}

export interface AnalyzeOptions {
    cwd: string;
    baseline: { ref: string; sha: string };
    candidate: { ref: string; sha: string };
    /** null skips the registry comparison (offline runs, tests) */
    fetchManifest: ManifestFetcher | null;
    concurrency?: number;
    /** Node.js version checked against 'engines'; default: the one running Ruckus */
    nodeVersion?: string;
    /** null/undefined skips release notes (offline runs, tests) */
    releaseSource?: GitHubReleaseSource | null;
}

export async function analyzeImpact(options: AnalyzeOptions): Promise<ImpactReport> {
    const { cwd, baseline, candidate } = options;
    const before = readProjectAt(cwd, baseline.sha);
    const after = readProjectAt(cwd, candidate.sha);
    if (before.manager !== after.manager) {
        throw new UnsupportedLockfileError(`The package manager changed between the commits (${before.manager} → ${after.manager}). Review this update manually.`);
    }

    const candidateGraph = parseLockGraph(after.manager, after.manifest, after.lockText);
    const diff = diffLockGraphs(parseLockGraph(before.manager, before.manifest, before.lockText), candidateGraph);
    const signalContext = {
        installedVersion: (name: string) => {
            const id = candidateGraph.resolve('', name);
            return id ? candidateGraph.nodes.get(id)!.version : null;
        },
        nodeVersion: options.nodeVersion ?? process.versions.node
    };

    const names = diff.direct.map(d => d.name);
    const hits = names.length ? grepAt(cwd, candidate.sha, IMPORT_GREP_PATTERN, SOURCE_PATHSPECS) : [];
    const imports = importReferences(hits, names);

    // Exact symbol use: parse only the files that import one of the changed packages
    const importingFiles = [...new Set([...imports.values()].flat().map(r => r.file))];
    const sources = importingFiles
        .map(file => ({ file, text: readFileAt(cwd, candidate.sha, file) }))
        .filter((f): f is { file: string; text: string } => f.text !== null && f.text.length < 2_000_000);
    const usages = findSymbolUsages(sources, names);
    const releaseSource = options.releaseSource ?? null;

    const fetch = options.fetchManifest;
    const load = async (name: string, version: string | null): Promise<{ manifest: PackageManifest | null; error: string | null }> => {
        if (!fetch || !version) return { manifest: null, error: null };
        try {
            return { manifest: await fetch(name, version), error: null };
        } catch (error) {
            return { manifest: null, error: (error as Error).message };
        }
    };

    const dependencies = await mapLimit(diff.direct, options.concurrency ?? 4, async change => {
        const [old, now] = await Promise.all([load(change.name, change.oldVersion), load(change.name, change.newVersion)]);
        const executables = binNames(change.name, now.manifest ?? old.manifest);
        // Without registry data, fall back to the package name as the executable ('vite', 'eslint')
        if (!executables.length && !change.name.startsWith('@')) executables.push(change.name);
        const references = [...(imports.get(change.name) ?? []), ...scriptReferences(after.manifest.scripts, executables)];
        const packageUsages = usages.filter(u => u.package === change.name);
        const manifest = now.manifest ?? old.manifest;
        const repoUrl = repositoryUrl(manifest);

        // Release notes only matter for packages the project uses
        let release: ReleaseEvidence | null = null;
        if (releaseSource && (references.length || packageUsages.length)) {
            const repo = manifest?.repository;
            release = await collectReleaseEvidence({
                source: releaseSource,
                packageName: change.name,
                oldVersion: change.oldVersion,
                newVersion: change.newVersion,
                repositoryUrl: repoUrl,
                directory: typeof repo === 'object' ? repo?.directory ?? null : null,
                mode: change.semverBreaking ? 'loose' : 'strict'
            });
        }

        return assessDependency({
            change,
            signals: manifestSignals(old.manifest, now.manifest, signalContext),
            references,
            usages: packageUsages,
            release,
            registryError: old.error ?? now.error,
            repositoryUrl: repoUrl
        });
    });

    return {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        packageManager: after.manager,
        ...(after.note ? { packageManagerNote: after.note } : {}),
        baseline,
        candidate,
        registryChecked: fetch !== null,
        releaseNotesChecked: releaseSource !== null,
        overall: overallStatus(dependencies),
        semverBreaking: dependencies.some(d => d.semverBreaking),
        dependencies,
        impactFindings: impactFindings(dependencies),
        transitiveChanges: diff.transitive
    };
}
