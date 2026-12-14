/**
 * The combined report for one candidate: posted as a PR/MR comment (one per PR, updated in place) and
 * archived by Jenkins as report.md.
 */
import { CveComparison, renderCveMarkdown } from '../security/cve-delta';
import { ImpactReport, renderImpactMarkdown } from '../impact/impact-report';
import { GateDecision, ValidationGateResult } from './status-policy';

export const REPORT_MARKER = '<!-- ruckus-renovate-report -->';

/** GitHub rejects comments over 65,536 characters */
export const MAX_COMMENT_LENGTH = 60_000;

const DECISION_TITLE: Record<GateDecision['decision'], string> = {
    PASSED: '✅ Passed',
    MANUAL_REVIEW: '👀 Passed, review needed',
    UNKNOWN: '⚪ Not enough evidence',
    BLOCKED: '⛔ Blocked'
};

export interface CandidateReportInput {
    branch: string;
    sha: string;
    decision: GateDecision;
    impact: ImpactReport | null;
    impactError?: string;
    cve: CveComparison;
    validation: ValidationGateResult;
    validationReused: boolean;
    validationLogTail?: string;
    reportUrl?: string;
    dryRun: boolean;
    /** Remediation guide (BLOCKED, or a check that could not run) */
    remediation?: string;
}

function details(summary: string, body: string): string[] {
    return ['<details>', `<summary>${summary}</summary>`, '', body.replace(/^# .*\n/, ''), '', '</details>', ''];
}

export function renderCandidateReport(input: CandidateReportInput): string {
    const { decision } = input;
    const title = decision.unknownReason === 'tool-failure' ? '⚠️ A check could not run'
        : decision.baselineProblem === 'dev-broken' ? '🔧 The development branch fails its own checks'
            : decision.baselineProblem === 'stale' ? '🔄 This branch needs the latest development branch'
                : DECISION_TITLE[decision.decision];

    const lines = [
        REPORT_MARKER,
        `## Ruckus dependency check: ${title}`,
        '',
        `Branch \`${input.branch}\` at \`${input.sha.slice(0, 7)}\`${input.reportUrl ? ` · [full report](${input.reportUrl})` : ''}${input.dryRun ? ' · dry run, nothing was posted' : ''}`,
        '',
        '| Check | Result |',
        '|---|---|',
        ...decision.statuses.map(s => `| \`${s.context}\` | ${s.state === 'success' ? '✅' : '❌'} ${s.description.replace(/\|/g, '\\|')} |`),
        ''
    ];

    if (decision.reasons.length) lines.push(...decision.reasons.map(r => `- ${r}`), '');

    if (input.remediation) {
        lines.push(input.remediation, '');
    } else if (decision.decision === 'BLOCKED') {
        lines.push('No PR is opened while this update is blocked. To fix it, push a commit to this branch with your own Git identity; the next run checks it again and opens the PR when every check passes.', '');
    } else if (decision.decision === 'UNKNOWN' && decision.unknownReason === 'tool-failure') {
        lines.push('A check could not run (see above). The next run retries it; the PR opens once every check has a result.', '');
    } else if (decision.unknownReason === 'baseline-failure') {
        lines.push('The same check fails without this update, so it cannot be judged. The next run checks it again.', '');
    }

    const validation = input.validation;
    if (validation.status === 'error') {
        lines.push(`Application validation could not run: ${validation.error}`, '');
    } else {
        lines.push(`Application validation ran: ${validation.ran.map(r => `\`${r}\``).join(' → ') || 'nothing'}${input.validationReused ? ' (result reused: same commit passed in an earlier run)' : ''}.`, '');
    }
    if (validation.status === 'failed' && input.validationLogTail) {
        lines.push(...details(`Validation log (last lines, failed at <code>${validation.failedStep}</code>)`, ['```text', input.validationLogTail.replace(/```/g, "'''"), '```'].join('\n')));
    }

    if (input.impact) lines.push(...details(`Dependency impact: <b>${input.impact.overall}</b>`, renderImpactMarkdown(input.impact)));
    else lines.push(`Dependency impact analysis failed: ${input.impactError ?? 'unknown error'}`, '');
    lines.push(...details(`CVE delta: <b>${input.cve.status}</b>`, renderCveMarkdown(input.cve)));

    let text = lines.join('\n');
    if (text.length > MAX_COMMENT_LENGTH) {
        const note = `\n\n_Report shortened to fit a comment${input.reportUrl ? `; see the [full report](${input.reportUrl})` : ''}._\n`;
        // Close an open <details> so the page renders correctly
        text = `${text.slice(0, MAX_COMMENT_LENGTH - note.length - 20)}\n\n</details>${note}`;
    }
    return text;
}

export const DASHBOARD_MARKER = '<!-- ruckus-renovate-dashboard -->';
/** Renovate's default Dependency Dashboard issue title */
export const DASHBOARD_TITLE = 'Dependency Dashboard';

export interface DashboardRow {
    branch: string;
    decision: GateDecision['decision'];
    retry: boolean;
    /** The base branch fails the same check ('dev-broken'), or the branch started from an old broken commit ('stale') */
    problem?: 'dev-broken' | 'stale';
    reasons: string[];
    reportUrl?: string;
}

/** One comment on the Dependency Dashboard issue listing the updates that get no PR, and why. */
export function renderDashboardComment(rows: DashboardRow[], options: { checkedAt: string; jobUrl?: string }): string {
    // The rows travel with the comment, so a re-check of one branch can update just its row
    const data = `<!-- ruckus-dashboard-data:${Buffer.from(JSON.stringify(rows)).toString('base64')} -->`;
    const lines = [DASHBOARD_MARKER, data, '## Ruckus: updates without a PR', ''];
    if (!rows.length) {
        lines.push(`✅ No update is blocked (last checked ${options.checkedAt}).`);
        return lines.join('\n');
    }
    if (rows.some(r => r.problem === 'dev-broken')) {
        lines.push('> ⚠️ **The development branch fails its own install, test or build.** Updates that fail the same way cannot be judged until it is fixed. Fix the development branch first; nothing has to change on those Renovate branches.', '');
    }
    lines.push(`Last checked ${options.checkedAt}. These branches get no PR until every check passes.`, '',
        '| Branch | Result | Why | Details |', '|---|---|---|---|');
    for (const row of rows) {
        const why = row.reasons.slice(0, 2).map(r => r.replace(/\|/g, '\\|').replace(/\n/g, ' ')).join('<br>') || '-';
        const result = row.problem === 'dev-broken' ? '🔧 development branch broken'
            : row.problem === 'stale' ? '🔄 branch needs updating'
                : row.retry ? '⚠️ check could not run' : '⛔ blocked';
        lines.push(`| \`${row.branch}\` | ${result} | ${why} | ${row.reportUrl ? `[how to fix](${row.reportUrl})` : '`ruckus-reports/` in the Jenkins build'} |`);
    }
    const job = options.jobUrl ? `[Build with Parameters](${options.jobUrl.replace(/\/?$/, '/')}build)` : 'Build with Parameters in the Jenkins job';
    lines.push('', '**Blocked:** fix it on the branch (commit with your own Git identity and push). Ruckus opens the PR once every check passes.',
        '**Check could not run:** nothing to change on the branch; the next run retries.');
    if (rows.some(r => r.problem === 'stale')) {
        lines.push('**Branch needs updating:** the branch started from a development commit that was broken and has been fixed since. The guide says how to update it (rebase checkbox, delete, or merge, depending on the branch).');
    }
    lines.push(`To re-check one branch now: ${job} with \`RECHECK_BRANCH\` set to the branch.`);
    return lines.join('\n');
}

/** The rows an earlier Dashboard comment was rendered from; [] when unreadable. */
export function parseDashboardRows(body: string | null): DashboardRow[] {
    const match = body?.match(/<!-- ruckus-dashboard-data:([A-Za-z0-9+/=]*) -->/);
    if (!match) return [];
    try {
        const rows = JSON.parse(Buffer.from(match[1]!, 'base64').toString('utf-8'));
        return Array.isArray(rows) ? rows.filter(r => r && typeof r.branch === 'string') : [];
    } catch {
        return [];
    }
}

/** Rows after a run: checked branches replace their old rows; rows of deleted branches are dropped. */
export function mergeDashboardRows(previous: DashboardRow[], current: DashboardRow[], checked: Set<string>, existing: Set<string>): DashboardRow[] {
    const kept = previous.filter(r => !checked.has(r.branch) && existing.has(r.branch));
    return [...kept, ...current].sort((a, b) => a.branch.localeCompare(b.branch));
}
