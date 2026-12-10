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
}

function details(summary: string, body: string): string[] {
    return ['<details>', `<summary>${summary}</summary>`, '', body.replace(/^# .*\n/, ''), '', '</details>', ''];
}

export function renderCandidateReport(input: CandidateReportInput): string {
    const { decision } = input;
    const title = decision.decision === 'UNKNOWN' && decision.unknownReason === 'tool-failure'
        ? '⚠️ A check could not run'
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

    if (decision.decision === 'BLOCKED') {
        lines.push('No PR is opened while this update is blocked. To fix it, push a commit to this branch with your own Git identity; the next run checks it again and opens the PR when every check passes.', '');
    } else if (decision.decision === 'UNKNOWN' && decision.unknownReason === 'tool-failure') {
        lines.push('A check could not run (see above). The next run retries it; the PR opens once every check has a result.', '');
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
