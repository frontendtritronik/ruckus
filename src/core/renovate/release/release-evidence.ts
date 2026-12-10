/**
 * Upstream evidence for one dependency update: the GitHub releases and CHANGELOG.md sections between
 * the old version (exclusive) and the new one (inclusive), the breaking changes they list, and links.
 *
 * Only repositories on github.com are read. Anything else, or a network/rate-limit problem, gives
 * "not checked" with a reason; it never fails the analysis.
 */
import { compareSemver, parseSemver } from '../impact/lockfile-diff';
import { BreakingItem, breakingItems, findMigrationLink, parseChangelog } from './changelog';
import { GitHubRelease, GitHubReleaseSource, parseBlobLink, parseGitHubRepo } from './github-releases';

export interface ReleaseNoteSource {
    version: string;
    kind: 'release' | 'changelog';
    url: string;
}

export interface BreakingChange extends BreakingItem {
    version: string;
    url: string;
}

export interface ReleaseEvidence {
    checked: boolean;
    /** Why nothing was checked, or what went wrong part-way */
    reason?: string;
    sources: ReleaseNoteSource[];
    breakingChanges: BreakingChange[];
    compareUrl: string | null;
    migrationUrl: string | null;
}

/** Version a tag stands for, when the tag belongs to this package ('v1.2.3', '1.2.3', 'pkg@1.2.3'). */
export function tagVersion(tag: string, packageName: string): string | null {
    const match = tag.match(/^(?:(.+)@)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
    if (!match) return null;
    if (match[1] !== undefined && match[1] !== packageName) return null;
    return match[2]!;
}

export function inRange(version: string, oldVersion: string, newVersion: string): boolean {
    if (parseSemver(version)?.prerelease && !parseSemver(newVersion)?.prerelease) return false;
    return compareSemver(version, oldVersion) > 0 && compareSemver(version, newVersion) <= 0;
}

const notChecked = (reason: string): ReleaseEvidence => ({ checked: false, reason, sources: [], breakingChanges: [], compareUrl: null, migrationUrl: null });

export async function collectReleaseEvidence(input: {
    source: GitHubReleaseSource;
    packageName: string;
    oldVersion: string | null;
    newVersion: string | null;
    repositoryUrl: string | null;
    /** 'repository.directory' from the package manifest (monorepos) */
    directory?: string | null;
    mode: 'strict' | 'loose';
}): Promise<ReleaseEvidence> {
    const { source, packageName, oldVersion, newVersion } = input;
    if (!oldVersion || !newVersion) return notChecked('The dependency was added or removed');
    const repo = parseGitHubRepo(input.repositoryUrl);
    if (!repo) return notChecked(input.repositoryUrl ? 'The repository is not on github.com' : 'The package has no repository URL');

    const sources: ReleaseNoteSource[] = [];
    const texts: { version: string; url: string; text: string }[] = [];
    let reason: string | undefined;

    // 1. GitHub releases
    let releases: GitHubRelease[] = [];
    let selected: (GitHubRelease & { version: string })[] = [];
    try {
        // Stop paging once a release at or below the old version of this package is loaded
        releases = await source.listReleases(repo, r => {
            const v = tagVersion(r.tagName, packageName);
            return v !== null && compareSemver(v, oldVersion) <= 0;
        });
        selected = releases
            .map(r => ({ ...r, version: tagVersion(r.tagName, packageName) ?? '' }))
            .filter(r => r.version && inRange(r.version, oldVersion, newVersion));
        for (const r of selected) {
            sources.push({ version: r.version, kind: 'release', url: r.url });
            texts.push({ version: r.version, url: r.url, text: `${r.name}\n${r.body}` });
        }
    } catch (error) {
        reason = `GitHub releases unavailable: ${(error as Error).message}`;
    }

    // 2. CHANGELOG.md when releases are missing or only point to it
    const thin = selected.length === 0 || selected.every(r => r.body.trim().length < 300);
    if (thin && !source.rateLimited) {
        const candidates: { gitRef: string; path: string }[] = [];
        for (const r of selected) {
            for (const link of r.body.matchAll(/https:\/\/github\.com\/[^\s)\]]+/g)) {
                const blob = parseBlobLink(link[0], repo);
                if (blob && /changelog\.md$/i.test(blob.path)) candidates.push(blob);
            }
        }
        if (input.directory) candidates.push({ gitRef: 'HEAD', path: `${input.directory.replace(/\/+$/, '')}/CHANGELOG.md` });
        candidates.push({ gitRef: 'HEAD', path: 'CHANGELOG.md' });

        const seen = new Set<string>();
        for (const candidate of candidates) {
            const key = `${candidate.gitRef}:${candidate.path}`;
            if (seen.has(key) || seen.size >= 3) continue;
            seen.add(key);
            try {
                const markdown = await source.rawFile(repo, candidate.gitRef, candidate.path);
                if (!markdown) continue;
                const sections = parseChangelog(markdown).filter(s => inRange(s.version, oldVersion, newVersion));
                if (sections.length === 0) continue;
                const base = `https://github.com/${repo.owner}/${repo.repo}/blob/${candidate.gitRef}/${candidate.path}`;
                for (const s of sections) {
                    if (!sources.some(x => x.version === s.version && x.kind === 'changelog')) {
                        sources.push({ version: s.version, kind: 'changelog', url: `${base}#${s.anchor}` });
                    }
                    texts.push({ version: s.version, url: `${base}#${s.anchor}`, text: s.text });
                }
                break;
            } catch (error) {
                reason ??= `CHANGELOG.md unavailable: ${(error as Error).message}`;
                break;
            }
        }
    }

    const breakingChanges: BreakingChange[] = [];
    const seenItems = new Set<string>();
    for (const t of texts) {
        for (const item of breakingItems(t.text, input.mode)) {
            if (seenItems.has(item.text)) continue;
            seenItems.add(item.text);
            breakingChanges.push({ ...item, version: t.version, url: t.url });
        }
    }

    const tagFor = (version: string) => releases.find(r => tagVersion(r.tagName, packageName) === version)?.tagName;
    const newTag = tagFor(newVersion);
    const oldTag = tagFor(oldVersion) ?? (newTag ? newTag.replace(newVersion, oldVersion) : undefined);
    const compareUrl = oldTag && newTag ? `https://github.com/${repo.owner}/${repo.repo}/compare/${oldTag}...${newTag}` : null;

    sources.sort((a, b) => compareSemver(b.version, a.version) || a.kind.localeCompare(b.kind));
    if (sources.length === 0 && !reason) reason = 'No release notes found for these versions';
    return {
        checked: sources.length > 0,
        ...(reason ? { reason } : {}),
        sources,
        breakingChanges,
        compareUrl,
        migrationUrl: texts.map(t => findMigrationLink(t.text)).find(Boolean) ?? null
    };
}

