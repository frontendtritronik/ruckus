/**
 * ruckus renovate analyze [--base <branch>] [--baseline <ref>] [--candidate <ref>] [--output <dir>] [--no-registry] [--no-release-notes] [--json]
 *
 * Gate 1 report for one Renovate candidate. Run it inside a clone of the repository; nothing is
 * checked out or changed. By default the candidate is HEAD and the baseline is where HEAD split off
 * the development branch (git merge-base), so changes made on dev since then are not counted.
 */
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../../core/logger';
import { analyzeImpact } from '../../core/renovate/impact/analyze';
import { mergeBase, resolveBaseRef, resolveCommit } from '../../core/renovate/impact/git-source';
import { renderImpactMarkdown } from '../../core/renovate/impact/impact-report';
import { npmViewFetcher } from '../../core/renovate/impact/manifest-diff';
import { GitHubReleaseSource } from '../../core/renovate/release/github-releases';
import { loadConfig } from '../../core/config';
import { getSecureToken } from '../../core/credentials';

/**
 * Token for public github.com release notes (raises GitHub's limit from 60 to 5,000 requests per hour):
 * RENOVATE_GITHUB_COM_TOKEN (what Jenkins provides) or GITHUB_TOKEN; locally, the token saved by
 * 'ruckus renovate init' when the project itself is on github.com.
 */
export function githubComToken(): string | undefined {
    const fromEnv = process.env.RENOVATE_GITHUB_COM_TOKEN || process.env.GITHUB_TOKEN;
    if (fromEnv) return fromEnv;
    try {
        const config = loadConfig();
        if (config.renovateProvider === 'github' && /^https?:\/\/(www\.)?github\.com\//i.test(config.renovateRepoUrl ?? '')) {
            return getSecureToken('github') ?? undefined;
        }
    } catch {
        // No ruckus.json or no saved token: unauthenticated requests still work
    }
    return undefined;
}

export const ANALYZE_USAGE = 'Usage: ruckus renovate analyze [--base <branch>] [--baseline <ref>] [--candidate <ref>] [--output <dir>] [--no-registry] [--no-release-notes] [--json]';

export interface AnalyzeArgs {
    base?: string;
    baseline?: string;
    candidate: string;
    output?: string;
    registry: boolean;
    releaseNotes: boolean;
    json: boolean;
}

export function parseAnalyzeArgs(args: string[]): AnalyzeArgs {
    const parsed: AnalyzeArgs = { candidate: 'HEAD', registry: true, releaseNotes: true, json: false };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === '--no-registry') { parsed.registry = false; continue; }
        if (arg === '--json') { parsed.json = true; continue; }
        if (arg === '--no-release-notes') { parsed.releaseNotes = false; continue; }
        const key = ({ '--base': 'base', '--baseline': 'baseline', '--candidate': 'candidate', '--output': 'output' } as const)[arg as '--base'];
        const value = args[i + 1];
        if (!key) throw new Error(`Unknown option '${arg}'.\n${ANALYZE_USAGE}`);
        if (!value || value.startsWith('--')) throw new Error(`Option ${arg} needs a value.\n${ANALYZE_USAGE}`);
        parsed[key] = value;
        i++;
    }
    return parsed;
}

export async function runAnalyzeCommand(rawArgs: string[], cwd = process.cwd()): Promise<number> {
    const args = parseAnalyzeArgs(rawArgs);
    if (!resolveCommit(cwd, 'HEAD')) throw new Error('Run this inside a git repository with at least one commit.');

    const candidateSha = resolveCommit(cwd, args.candidate);
    if (!candidateSha) throw new Error(`Candidate '${args.candidate}' was not found.`);

    let baselineRef: string;
    let baselineSha: string;
    if (args.baseline) {
        const sha = resolveCommit(cwd, args.baseline);
        if (!sha) throw new Error(`Baseline '${args.baseline}' was not found.`);
        baselineRef = args.baseline;
        baselineSha = sha;
    } else {
        const base = resolveBaseRef(cwd, args.base);
        baselineSha = mergeBase(cwd, base, candidateSha);
        baselineRef = `merge-base with ${base}`;
    }

    const releaseSource = args.releaseNotes ? new GitHubReleaseSource({ token: githubComToken() }) : null;
    const report = await analyzeImpact({
        cwd,
        baseline: { ref: baselineRef, sha: baselineSha },
        candidate: { ref: args.candidate, sha: candidateSha },
        fetchManifest: args.registry ? npmViewFetcher({ cwd }) : null,
        releaseSource
    });

    if (args.output) {
        const dir = path.resolve(cwd, args.output);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'dependency-impact.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
        fs.writeFileSync(path.join(dir, 'dependency-impact.md'), renderImpactMarkdown(report), 'utf-8');
    }

    if (args.json) {
        console.log(JSON.stringify(report, null, 2));
        return 0;
    }

    console.log(`\nDependency impact: ${report.overall}`);
    console.log(`   Compared ${baselineSha.slice(0, 7)} (${baselineRef}) -> ${candidateSha.slice(0, 7)} (${args.candidate}), ${report.packageManager}`);
    if (releaseSource?.rateLimited) logger.warning('GitHub rate limit reached: some release notes were not checked. Set RENOVATE_GITHUB_COM_TOKEN (or GITHUB_TOKEN) to a github.com token.');
    if (!report.registryChecked) logger.warning('Registry check skipped (--no-registry): package metadata was not compared.');
    if (report.dependencies.length === 0) console.log('   No direct dependency changed.');
    for (const d of report.dependencies) {
        const uses = d.references.length ? `, used in ${d.references.length} place(s)` : '';
        const affected = d.affectedApis.length ? `; breaking change affects ${d.affectedApis.join(', ')}` : '';
        console.log(`   - ${d.name} ${d.oldVersion ?? 'none'} -> ${d.newVersion ?? 'none'} (${d.updateType}${uses}): ${d.status}${affected}`);
    }
    console.log(`   Transitive package changes: ${report.transitiveChanges.length}`);
    if (args.output) {
        logger.success(`Report written to ${path.join(args.output, 'dependency-impact.md')} (and .json)`);
    } else {
        console.log("   Add '--output <dir>' for the full Markdown and JSON report.");
    }
    return 0;
}
