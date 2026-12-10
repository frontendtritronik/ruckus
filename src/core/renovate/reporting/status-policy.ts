/**
 * Turns the three gate results of one Renovate candidate into the final decision, the three
 * 'ruckus/*' commit statuses and the PR labels.
 *
 * Result -> status -> PR (agreed table, see Ruckus-Renovate-v2-implementation.md):
 *   PASSED                              all green                    PR opened
 *   MANUAL_REVIEW                       green + 'needs-review'       PR opened
 *   UNKNOWN, release evidence missing   green + 'needs-review'       PR opened
 *   UNKNOWN, a tool failed              red                          no PR until a later run succeeds
 *   BLOCKED                             red                          no PR; listed on the Dependency Dashboard
 *
 * Renovate opens the PR only when every status is green ('status-success'), so "red" here means
 * "no PR", and labels only matter once a PR exists.
 */
import { CommitState } from '../../providers/client';
import { CveComparison, cveStatusDescription } from '../security/cve-delta';

export type ImpactStatus = 'CONFIRMED_IMPACT' | 'LIKELY_IMPACT' | 'POTENTIAL_IMPACT' | 'NOT_OBSERVED' | 'UNKNOWN';
export type Decision = 'PASSED' | 'MANUAL_REVIEW' | 'BLOCKED' | 'UNKNOWN';

export const NEEDS_REVIEW_LABEL = 'needs-review';

export interface ImpactGateResult {
    /** Set when the analyzer itself failed */
    error?: string;
    /** Impact status of every changed dependency */
    statuses: ImpactStatus[];
    /** At least one update that is breaking by semver: major, 0.x minor, 0.0.x patch, or a removed dependency */
    majorUpdate: boolean;
}

export type ValidationGateResult =
    | { status: 'passed'; ran: string[] }
    /** install, test or build failed: the candidate itself is broken */
    | { status: 'failed'; ran: string[]; failedStep: string }
    /** the validation could not run (missing tool, agent problem) */
    | { status: 'error'; error: string };

export interface GateStatus {
    context: string;
    state: Exclude<CommitState, 'pending'>;
    description: string;
}

export interface GateDecision {
    decision: Decision;
    /** UNKNOWN because evidence is missing (PR opens) vs. because a tool failed (no PR) */
    unknownReason?: 'evidence-missing' | 'tool-failure';
    statuses: GateStatus[];
    labels: string[];
    reasons: string[];
}

export const STATUS_CONTEXT = {
    impact: 'ruckus/dependency-impact',
    cve: 'ruckus/cve-delta',
    application: 'ruckus/application'
} as const;

export function decideCandidate(impact: ImpactGateResult, cve: CveComparison, validation: ValidationGateResult): GateDecision {
    const blocking: string[] = [];
    const toolFailures: string[] = [];
    const review: string[] = [];
    const missingEvidence: string[] = [];

    // Gate 1: dependency impact
    let impactStatus: GateStatus;
    if (impact.error) {
        toolFailures.push(`Dependency impact analysis failed: ${impact.error}`);
        impactStatus = { context: STATUS_CONTEXT.impact, state: 'failure', description: 'Impact analysis failed; will retry next run' };
    } else if (impact.statuses.includes('CONFIRMED_IMPACT')) {
        blocking.push('A changed API is used by the project and validation failed (confirmed impact).');
        impactStatus = { context: STATUS_CONTEXT.impact, state: 'failure', description: 'Confirmed breaking impact; fix needed' };
    } else {
        if (impact.statuses.includes('LIKELY_IMPACT')) review.push('A changed API appears to be used by the project (likely impact).');
        if (impact.statuses.includes('POTENTIAL_IMPACT')) review.push('An updated package is used but the affected APIs could not be mapped (potential impact).');
        if (impact.majorUpdate) review.push('Includes an update that is breaking by semantic versioning (major, or 0.x minor).');
        if (impact.statuses.includes('UNKNOWN')) missingEvidence.push('Release notes or registry data were incomplete for at least one package.');
        impactStatus = {
            context: STATUS_CONTEXT.impact,
            state: 'success',
            description: review.length ? 'Review needed (see report)' : missingEvidence.length ? 'Evidence incomplete; review recommended' : 'No blocking impact found'
        };
    }

    // Gate 2: CVE delta
    if (cve.status === 'ERROR') toolFailures.push(`Security scan failed: ${cve.error ?? 'unknown error'}`);
    if (cve.status === 'BLOCKED') blocking.push(`${cve.counts.blocking} new HIGH/CRITICAL vulnerability(ies).`);
    const cveStatus: GateStatus = {
        context: STATUS_CONTEXT.cve,
        state: cve.status === 'PASSED' ? 'success' : 'failure',
        description: cveStatusDescription(cve)
    };

    // Gate 3: application validation
    let appStatus: GateStatus;
    if (validation.status === 'passed') {
        appStatus = { context: STATUS_CONTEXT.application, state: 'success', description: `Passed: ${validation.ran.join(', ') || 'install only'}` };
    } else if (validation.status === 'failed') {
        blocking.push(`Application validation failed at '${validation.failedStep}'.`);
        appStatus = { context: STATUS_CONTEXT.application, state: 'failure', description: `Failed at ${validation.failedStep}` };
    } else {
        toolFailures.push(`Application validation could not run: ${validation.error}`);
        appStatus = { context: STATUS_CONTEXT.application, state: 'failure', description: 'Validation could not run; will retry next run' };
    }

    const statuses = [impactStatus, cveStatus, appStatus];

    if (blocking.length) {
        return { decision: 'BLOCKED', statuses, labels: [], reasons: [...blocking, ...toolFailures, ...review] };
    }
    if (toolFailures.length) {
        return { decision: 'UNKNOWN', unknownReason: 'tool-failure', statuses, labels: [], reasons: [...toolFailures, ...review] };
    }
    if (review.length) {
        return { decision: 'MANUAL_REVIEW', statuses, labels: [NEEDS_REVIEW_LABEL], reasons: [...review, ...missingEvidence] };
    }
    if (missingEvidence.length) {
        return { decision: 'UNKNOWN', unknownReason: 'evidence-missing', statuses, labels: [NEEDS_REVIEW_LABEL], reasons: missingEvidence };
    }
    return { decision: 'PASSED', statuses, labels: [], reasons: [] };
}
