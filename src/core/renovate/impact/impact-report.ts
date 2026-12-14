/**
 * Gate 1 (dependency impact): assesses every direct change with the spec's status names and renders
 * the report. Transitive changes are listed for context and do not change the status.
 *
 *   CONFIRMED_IMPACT  LIKELY_IMPACT, and the application validation failed (applyValidationOutcome)
 *   LIKELY_IMPACT     a breaking change in the release notes names an API the project uses
 *   POTENTIAL_IMPACT  the package is used and the update carries a breaking signal that could not be
 *                     mapped to specific APIs: semver-major (or 0.x minor) without usable release notes,
 *                     a breaking note without API names, an unmet peer requirement, a removed export
 *                     subpath / entry point / type declarations, an engines range that excludes the
 *                     pipeline's Node.js, or a deprecated new version
 *   NOT_OBSERVED      no breaking signal; or the package is not used; or every listed breaking change
 *                     names APIs and none of them is used
 *   UNKNOWN           registry data could not be loaded, so signals cannot be checked
 *
 * Changes that do not break consumers (wider peer ranges, added exports, moved entry files) are listed
 * as informational and do not raise the status.
 */
import { ImpactGateResult, ImpactStatus } from '../reporting/status-policy';
import { BreakingChange, ReleaseEvidence } from '../release/release-evidence';
import { apiNames } from '../release/changelog';
import { DirectChange, TransitiveChange } from './lockfile-diff';
import { PackageManager } from './lockfile';
import { ManifestSignal } from './manifest-diff';
import { CodeReference } from './source-usage';
import { SymbolUsage } from './symbol-usage';

export type Confidence = 'high' | 'medium' | 'low';

export interface DependencyAssessment extends DirectChange {
    status: ImpactStatus;
    confidence: Confidence;
    signals: ManifestSignal[];
    /** Import statements and package.json scripts */
    references: CodeReference[];
    /** Every use of the package's exports found by the TypeScript scan (capped) */
    usages: SymbolUsage[];
    release: ReleaseEvidence | null;
    /** Used APIs named by a breaking change */
    affectedApis: string[];
    /** Uses of the affected APIs */
    codeReferences: SymbolUsage[];
    evidence: string[];
    recommendations: string[];
    repositoryUrl: string | null;
    registryError: string | null;
}

/** Spec section 9.1 */
export interface ImpactFinding {
    type: 'BREAKING_CHANGE' | 'BREAKING_SIGNAL';
    package: string;
    fromVersion: string | null;
    toVersion: string | null;
    status: ImpactStatus;
    confidence: Confidence;
    upstreamEvidence: { title: string; url: string }[];
    affectedApis: string[];
    codeReferences: { file: string; line: number; column: number; symbol: string; usage: string; snippet: string }[];
    compareUrl: string | null;
    migrationUrl: string | null;
    recommendedVerification: string[];
}

export interface ImpactReport {
    schemaVersion: 1;
    generatedAt: string;
    packageManager: PackageManager;
    /** Both lockfiles exist: which one was used and why */
    packageManagerNote?: string;
    baseline: { ref: string; sha: string };
    candidate: { ref: string; sha: string };
    registryChecked: boolean;
    releaseNotesChecked: boolean;
    overall: ImpactStatus;
    semverBreaking: boolean;
    /** Set by applyValidationOutcome() */
    validation?: 'passed' | 'failed';
    dependencies: DependencyAssessment[];
    impactFindings: ImpactFinding[];
    transitiveChanges: TransitiveChange[];
}

const MAX_USAGES = 200;

/** Breaking changes that name an API the project uses, and those API names. */
export function matchBreakingChanges(changes: BreakingChange[], symbols: Set<string>): { matched: BreakingChange[]; apis: string[] } {
    const apis = new Set<string>();
    const matched = changes.filter(change => {
        const hits = change.apis.flatMap(apiNames).filter(name => symbols.has(name));
        hits.forEach(h => apis.add(h));
        return hits.length > 0;
    });
    return { matched, apis: [...apis].sort() };
}

export function assessDependency(input: {
    change: DirectChange;
    signals: ManifestSignal[];
    references: CodeReference[];
    usages?: SymbolUsage[];
    release?: ReleaseEvidence | null;
    registryError: string | null;
    repositoryUrl: string | null;
}): DependencyAssessment {
    const { change, signals, references, registryError } = input;
    const usages = input.usages ?? [];
    const release = input.release ?? null;
    const evidence: string[] = [];
    const recommendations: string[] = [];

    if (change.updateType === 'removed') evidence.push('The direct dependency was removed.');
    else if (change.semverBreaking) evidence.push(change.updateType === 'major'
        ? 'Major version update: breaking changes are allowed by semantic versioning.'
        : 'Below 1.0 this update counts as breaking under semantic versioning.');
    const reviewSignals = signals.filter(s => s.needsReview);
    for (const signal of reviewSignals) evidence.push(signal.label);
    const risky = change.semverBreaking || reviewSignals.length > 0;
    const used = references.length > 0 || usages.length > 0;

    const symbols = new Set(usages.filter(u => u.symbol !== '*').map(u => u.symbol));
    const { matched, apis: affectedApis } = used && release ? matchBreakingChanges(release.breakingChanges, symbols) : { matched: [], apis: [] };
    const codeReferences = usages.filter(u => affectedApis.includes(u.symbol) && u.kind !== 'import').slice(0, 50);

    if (matched.length) {
        evidence.push(`Release notes list a breaking change to ${affectedApis.map(a => `\`${a}\``).join(', ')}, which this project uses (${codeReferences.length} place(s)).`);
    }
    if (symbols.size) evidence.push(`Uses ${symbols.size} export(s): ${[...symbols].sort().slice(0, 12).join(', ')}${symbols.size > 12 ? ', …' : ''}.`);
    else if (references.some(r => r.kind === 'import')) evidence.push(`Imported in ${new Set(references.filter(r => r.kind === 'import').map(r => r.file)).size} file(s).`);
    if (references.some(r => r.kind === 'script')) evidence.push('Called from package.json scripts.');
    if (!used && change.updateType !== 'removed') evidence.push('No direct import or script use found; it may still be used through configuration or another package.');
    if (release?.checked) {
        evidence.push(`Release notes checked for ${new Set(release.sources.map(s => s.version)).size} version(s): ${release.breakingChanges.length} breaking change(s) listed.`);
    } else if (release?.reason && (risky || used)) {
        evidence.push(`Release notes not checked: ${release.reason}.`);
    }

    if (matched.length) recommendations.push(`Update the code that uses ${affectedApis.join(', ')} as described in the release notes.`);
    else if (risky) recommendations.push('Read the release notes or migration guide for this version range before merging.');
    if (reviewSignals.some(s => s.field === 'peerDependencies')) recommendations.push('Update the peer packages listed above, or keep the old version.');
    if (reviewSignals.some(s => ['exports', 'main', 'module', 'types'].includes(s.field))) recommendations.push('Check the imports listed below still resolve: the package changed its entry points in a breaking way.');
    if (reviewSignals.some(s => s.field === 'engines')) recommendations.push('Check the Jenkins and production Node.js versions against the new engines range.');
    for (const signal of signals.filter(s => !s.needsReview)) evidence.push(`${signal.label} (informational)`);

    let status: ImpactStatus;
    let confidence: Confidence;
    if (registryError && change.updateType !== 'removed') {
        status = 'UNKNOWN';
        confidence = 'low';
        evidence.push(`Registry data unavailable: ${registryError}`);
        recommendations.push('Review the release notes manually: registry data could not be loaded.');
    } else if (matched.length) {
        status = 'LIKELY_IMPACT';
        confidence = 'high';
    } else if (risky && used) {
        const semverOnly = reviewSignals.length === 0;
        const notes = release?.checked ? release.breakingChanges : [];
        if (semverOnly && notes.length > 0 && notes.every(n => n.apis.length > 0)) {
            status = 'NOT_OBSERVED';
            confidence = 'medium';
            evidence.push('Every breaking change in the release notes names specific APIs, and none of them is used by this project.');
        } else {
            status = 'POTENTIAL_IMPACT';
            confidence = 'medium';
            if (notes.some(n => n.apis.length === 0)) evidence.push('Some breaking changes do not name specific APIs, so their effect on this project could not be checked.');
        }
    } else {
        status = 'NOT_OBSERVED';
        confidence = risky ? 'medium' : 'high';
    }

    return {
        ...change,
        status,
        confidence,
        signals,
        references,
        usages: usages.slice(0, MAX_USAGES),
        release,
        affectedApis,
        codeReferences,
        evidence,
        recommendations: [...new Set(recommendations)],
        repositoryUrl: input.repositoryUrl,
        registryError
    };
}

const STATUS_ORDER: ImpactStatus[] = ['CONFIRMED_IMPACT', 'LIKELY_IMPACT', 'POTENTIAL_IMPACT', 'UNKNOWN', 'NOT_OBSERVED'];

export function overallStatus(dependencies: { status: ImpactStatus }[]): ImpactStatus {
    for (const status of STATUS_ORDER) {
        if (dependencies.some(d => d.status === status)) return status;
    }
    return 'NOT_OBSERVED';
}

export function impactFindings(dependencies: DependencyAssessment[]): ImpactFinding[] {
    return dependencies
        .filter(d => ['CONFIRMED_IMPACT', 'LIKELY_IMPACT', 'POTENTIAL_IMPACT'].includes(d.status))
        .map(d => {
            const affected = d.affectedApis.length > 0;
            const notes = affected
                ? (d.release?.breakingChanges ?? []).filter(b => b.apis.flatMap(apiNames).some(n => d.affectedApis.includes(n)))
                : (d.release?.breakingChanges ?? []);
            const refs = affected ? d.codeReferences : d.usages.filter(u => u.kind !== 'import');
            return {
                type: affected ? 'BREAKING_CHANGE' as const : 'BREAKING_SIGNAL' as const,
                package: d.name,
                fromVersion: d.oldVersion,
                toVersion: d.newVersion,
                status: d.status,
                confidence: d.confidence,
                upstreamEvidence: notes.slice(0, 10).map(n => ({ title: n.text, url: n.url })),
                affectedApis: d.affectedApis,
                codeReferences: refs.slice(0, 20).map(u => ({ file: u.file, line: u.line, column: u.column, symbol: u.expression, usage: u.kind, snippet: u.snippet })),
                compareUrl: d.release?.compareUrl ?? null,
                migrationUrl: d.release?.migrationUrl ?? null,
                recommendedVerification: ['Run the related tests', 'Run the production build', ...(affected ? [`Review every use of ${d.affectedApis.join(', ')}`] : [])]
            };
        });
}

/**
 * After the application validation: LIKELY_IMPACT becomes CONFIRMED_IMPACT when the validation failed
 * (the changed API is used and the checks broke).
 */
export function applyValidationOutcome(report: ImpactReport, validation: 'passed' | 'failed'): ImpactReport {
    const dependencies = report.dependencies.map(d => validation === 'failed' && d.status === 'LIKELY_IMPACT'
        ? { ...d, status: 'CONFIRMED_IMPACT' as const, evidence: [...d.evidence, 'The application validation failed while this breaking change applies.'] }
        : d);
    return { ...report, validation, dependencies, overall: overallStatus(dependencies), impactFindings: impactFindings(dependencies) };
}

/** Input for status-policy.ts decideCandidate(). */
export function toImpactGateResult(report: ImpactReport): ImpactGateResult {
    return { statuses: report.dependencies.map(d => d.status), majorUpdate: report.semverBreaking };
}

const STATUS_LABEL: Record<ImpactStatus, string> = {
    CONFIRMED_IMPACT: '🔴 Confirmed impact',
    LIKELY_IMPACT: '🟠 Likely impact',
    POTENTIAL_IMPACT: '🟡 Potential impact: review',
    NOT_OBSERVED: '🟢 No impact observed',
    UNKNOWN: '⚪ Not enough evidence'
};

const md = (value: string) => value.replace(/\|/g, '\\|');
/** JSON for a table cell, cut to a readable length */
const brief = (value: unknown) => {
    const text = JSON.stringify(value ?? null);
    return text.length > 200 ? `${text.slice(0, 199)}…` : text;
};
const version = (v: string | null) => `\`${v ?? 'none'}\``;
const codeRef = (u: { file: string; line: number; column: number; snippet: string }) => `- \`${u.file}:${u.line}:${u.column}\` — \`${md(u.snippet.replace(/`/g, "'"))}\``;

export function renderImpactMarkdown(report: ImpactReport): string {
    const lines = [
        '# Dependency Impact Report',
        '',
        `**Overall:** ${STATUS_LABEL[report.overall]} (\`${report.overall}\`)`,
        '',
        `- Direct dependency changes: ${report.dependencies.length}`,
        `- Transitive package changes: ${report.transitiveChanges.length}`,
        `- Package manager: ${report.packageManager}${report.packageManagerNote ? ` (${report.packageManagerNote})` : ''}`,
        `- Compared: \`${report.baseline.sha.slice(0, 7)}\` (baseline, ${report.baseline.ref}) → \`${report.candidate.sha.slice(0, 7)}\` (${report.candidate.ref})`,
        ...(report.validation ? [`- Application validation: ${report.validation}`] : []),
        ...(report.registryChecked ? [] : ['- Registry check: **skipped** (package metadata was not compared)']),
        ...(report.releaseNotesChecked ? [] : ['- Release notes: **skipped**']),
        ''
    ];

    if (report.dependencies.length === 0) {
        lines.push('No direct dependency changed.', '');
    } else {
        lines.push('| Package | Update | Type | Status | Main evidence |', '|---|---|---|---|---|');
        for (const d of report.dependencies) {
            lines.push(`| \`${d.name}\` | ${version(d.oldVersion)} → ${version(d.newVersion)} | ${d.updateType} | ${STATUS_LABEL[d.status]} | ${md(d.evidence[0] ?? '-')} |`);
        }
        lines.push('');
    }

    for (const d of report.dependencies) {
        lines.push(
            `## ${d.name} ${d.oldVersion ?? 'none'} → ${d.newVersion ?? 'none'}`,
            '',
            `- Status: **${d.status}** (confidence: ${d.confidence})`,
            `- Update: ${d.updateType}${d.semverBreaking ? ' (breaking by semver)' : ''}, ${d.dependencyType} dependency`,
            `- Declared range: ${version(d.oldRange)} → ${version(d.newRange)}`,
            ...(d.repositoryUrl ? [`- Repository: ${d.repositoryUrl}`] : []),
            ...(d.release?.compareUrl ? [`- Code changes: ${d.release.compareUrl}`] : []),
            ...(d.release?.migrationUrl ? [`- Migration guide: ${d.release.migrationUrl}`] : []),
            ''
        );
        if (d.evidence.length) lines.push('Evidence:', '', ...d.evidence.map(e => `- ${e}`), '');
        const changed = d.signals.filter(s => s.field !== 'deprecated' && s.needsReview);
        if (changed.length) {
            lines.push('| Field | Before | After |', '|---|---|---|');
            for (const s of changed) lines.push(`| \`${s.field}\` | ${md(`\`${brief(s.before)}\``)} | ${md(`\`${brief(s.after)}\``)} |`);
            lines.push('');
        }

        const breaking = d.release?.breakingChanges ?? [];
        if (breaking.length) {
            const hit = (b: BreakingChange) => b.apis.flatMap(apiNames).some(n => d.affectedApis.includes(n));
            const ordered = [...breaking.filter(hit), ...breaking.filter(b => !hit(b))];
            lines.push('Breaking changes in the release notes:', '');
            for (const b of ordered.slice(0, 15)) lines.push(`- ${hit(b) ? '⚠️ ' : ''}**${b.version}**: ${b.text} ([source](${b.url}))`);
            if (breaking.length > 15) lines.push(`- …and ${breaking.length - 15} more (see the JSON report)`);
            lines.push('');
        } else if (d.release?.sources.length) {
            lines.push(`Release notes: ${d.release.sources.slice(0, 5).map(s => `[${s.version}](${s.url})`).join(', ')}${d.release.sources.length > 5 ? ', …' : ''}`, '');
        }

        if (d.codeReferences.length) {
            lines.push('Affected code:', '', ...d.codeReferences.slice(0, 20).map(codeRef));
            if (d.codeReferences.length > 20) lines.push(`- …and ${d.codeReferences.length - 20} more`);
            lines.push('');
        } else if (d.status !== 'NOT_OBSERVED' && (d.usages.length || d.references.length)) {
            const uses = d.usages.filter(u => u.kind !== 'import');
            lines.push('Code to review:', '');
            for (const u of uses.slice(0, 20)) lines.push(codeRef(u));
            if (uses.length > 20) lines.push(`- …and ${uses.length - 20} more (see the JSON report)`);
            if (!uses.length) for (const r of d.references.filter(r => r.kind === 'import').slice(0, 20)) lines.push(codeRef(r));
            for (const r of d.references.filter(r => r.kind === 'script')) lines.push(`- \`package.json\` script ${md(r.snippet)}`);
            lines.push('');
        }
        if (d.recommendations.length) lines.push('Recommended checks:', '', ...d.recommendations.map(r => `- ${r}`), '');
    }

    if (report.transitiveChanges.length) {
        lines.push('## Transitive changes', '', '| Package | Before | After | Update | Pulled in by |', '|---|---|---|---|---|');
        for (const t of report.transitiveChanges.slice(0, 100)) {
            lines.push(`| \`${t.name}\` | ${t.oldVersions.join(', ') || 'none'} | ${t.newVersions.join(', ') || 'none'} | ${t.updateType} | ${md(t.path.join(' → '))} |`);
        }
        if (report.transitiveChanges.length > 100) lines.push('', `…and ${report.transitiveChanges.length - 100} more (see the JSON report).`);
        lines.push('');
    }

    lines.push('_Generated by `ruckus renovate analyze`. It reports evidence and risk signals; it cannot prove runtime behaviour beyond the automated checks._', '');
    return lines.join('\n');
}
