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

export type ValidationStepName = 'install' | 'test' | 'build';

/** The same checks on the commit the candidate branched from (and on the current base, when that differs) */
export interface BaselineCheck {
    sha: string;
    result: 'passed' | 'failed' | 'error';
    failedStep?: string;
    failedStepName?: ValidationStepName;
    errorLines?: string[];
    error?: string;
    /** The current head of the base branch, checked when the candidate's own base commit fails */
    head?: { sha: string; result: 'passed' | 'failed' | 'error'; failedStep?: string };
}

export type ValidationGateResult =
    | { status: 'passed'; ran: string[] }
    /** install, test or build failed; 'baseline' tells whether the base branch fails the same way */
    | { status: 'failed'; ran: string[]; failedStep: string; failedStepName?: ValidationStepName; baseline?: BaselineCheck }
    /** the validation could not run (missing tool, agent problem) */
    | { status: 'error'; error: string };

export interface GateStatus {
    context: string;
    state: Exclude<CommitState, 'pending'>;
    description: string;
}

export interface GateDecision {
    decision: Decision;
    /**
     * Why the result is UNKNOWN: evidence is missing (PR opens), a tool failed (no PR), or the base branch
     * itself fails the same check so the update cannot be judged (no PR)
     */
    unknownReason?: 'evidence-missing' | 'tool-failure' | 'baseline-failure';
    /** baseline-failure: the base branch is broken now ('dev-broken'), or only the old commit this branch started from ('stale') */
    baselineProblem?: 'dev-broken' | 'stale';
    statuses: GateStatus[];
    labels: string[];
    reasons: string[];
}

export const STATUS_CONTEXT = {
    impact: 'ruckus/dependency-impact',
    cve: 'ruckus/cve-delta',
    application: 'ruckus/application'
} as const;

/** Shown on a commit while Ruckus checks it; replaced by the result when the check finishes */
/** Added to every status a local 'ruckus renovate check' posts, so a laptop result is recognisable */
export const LOCAL_STATUS_MARK = ' (checked locally)';

export function markLocal(description: string, local: boolean): string {
    return local && !description.endsWith(LOCAL_STATUS_MARK) ? `${description}${LOCAL_STATUS_MARK}` : description;
}

export const PENDING_STATUSES: { context: string; state: 'pending'; description: string }[] = [
    { context: STATUS_CONTEXT.impact, state: 'pending', description: 'Checking how the update affects the code…' },
    { context: STATUS_CONTEXT.cve, state: 'pending', description: 'Scanning for new vulnerabilities…' },
    { context: STATUS_CONTEXT.application, state: 'pending', description: 'Running install, test and build…' }
];

const STEP_ORDER: Record<ValidationStepName, number> = { install: 0, test: 1, build: 2 };

/**
 * True when the candidate's failure says nothing about the update: its base commit fails at the same
 * step or an earlier one. A candidate that fails earlier than its base broke something itself.
 */
export function baselineExplainsFailure(validation: ValidationGateResult): boolean {
    if (validation.status !== 'failed' || validation.baseline?.result !== 'failed') return false;
    const candidate = validation.failedStepName;
    const base = validation.baseline.failedStepName;
    if (!candidate || !base) return false;
    return STEP_ORDER[candidate] >= STEP_ORDER[base];
}

/** Candidates that get no PR: BLOCKED, a check that could not run, or a broken base branch. */
export function getsNoPullRequest(decision: GateDecision): boolean {
    return decision.decision === 'BLOCKED' || (decision.decision === 'UNKNOWN' && (decision.unknownReason === 'tool-failure' || decision.unknownReason === 'baseline-failure'));
}

export function decideCandidate(impact: ImpactGateResult, cve: CveComparison, validation: ValidationGateResult): GateDecision {
    const blocking: string[] = [];
    const toolFailures: string[] = [];
    const review: string[] = [];
    const missingEvidence: string[] = [];
    const baselineFailures: string[] = [];
    let baselineProblem: GateDecision['baselineProblem'];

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
    } else if (validation.status === 'failed' && baselineExplainsFailure(validation)) {
        const base = validation.baseline!;
        const short = base.sha.slice(0, 7);
        if (base.head?.result === 'passed') {
            baselineProblem = 'stale';
            baselineFailures.push(`This branch starts from development commit ${short}, which fails at '${base.failedStep}' as well. The development branch has been fixed since (${base.head.sha.slice(0, 7)} passes): bring that fix into this branch.`);
            appStatus = { context: STATUS_CONTEXT.application, state: 'failure', description: 'Based on a broken dev commit; update this branch' };
        } else {
            baselineProblem = 'dev-broken';
            baselineFailures.push(`The development branch fails at '${base.failedStep}' as well (commit ${(base.head?.sha ?? base.sha).slice(0, 7)}), so this update cannot be judged. Fix the development branch first.`);
            appStatus = { context: STATUS_CONTEXT.application, state: 'failure', description: `Dev branch also fails at ${base.failedStep}; fix dev first` };
        }
    } else if (validation.status === 'failed') {
        const note = validation.baseline?.result === 'failed' ? ` (the development branch fails later, at '${validation.baseline.failedStep}')` : '';
        blocking.push(`Application validation failed at '${validation.failedStep}'${note}.`);
        appStatus = { context: STATUS_CONTEXT.application, state: 'failure', description: `Failed at ${validation.failedStep}` };
    } else {
        toolFailures.push(`Application validation could not run: ${validation.error}`);
        appStatus = { context: STATUS_CONTEXT.application, state: 'failure', description: 'Validation could not run; will retry next run' };
    }

    const statuses = [impactStatus, cveStatus, appStatus];

    if (blocking.length) {
        return { decision: 'BLOCKED', statuses, labels: [], reasons: [...blocking, ...toolFailures, ...review] };
    }
    if (baselineFailures.length) {
        return { decision: 'UNKNOWN', unknownReason: 'baseline-failure', baselineProblem, statuses, labels: [], reasons: [...baselineFailures, ...toolFailures, ...review] };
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
