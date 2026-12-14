/**
 * 'ruckus renovate publish', after Renovate's second pass:
 *   1. opens a PR for every renovate/* branch a developer fixed that now passes (Renovate never does);
 *   2. adds the labels and the report comment to the open PR of every branch checked in this run,
 *      as long as the branch still points at the commit that was checked.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ProviderClient } from '../../providers/client';
import { EditedBranchOutcome, openPrsForEditedBranches } from '../edited-branches';
import { DASHBOARD_MARKER, DASHBOARD_TITLE, DashboardRow, REPORT_MARKER, mergeDashboardRows, parseDashboardRows, renderDashboardComment } from '../reporting/markdown-renderer';
import { CandidateResult } from './gate';
import { getsNoPullRequest } from '../reporting/status-policy';
import { PipelineContext, artifactUrl } from './context';
import { RENOVATE_BRANCH_PREFIX } from './workspace';

export interface PublishedRow {
    branch: string;
    decision: string;
    pr: string;
    action: string;
}

export async function publishResults(options: {
    context: PipelineContext;
    client: ProviderClient;
    results: CandidateResult[];
    log?: (message: string) => void;
}): Promise<{ edited: EditedBranchOutcome[]; rows: PublishedRow[]; dashboard: string }> {
    const { context, client, results } = options;
    const log = options.log ?? (() => {});

    const edited = await openPrsForEditedBranches(client, {
        baseBranch: context.baseBranch,
        branchPrefix: RENOVATE_BRANCH_PREFIX,
        botEmail: context.botEmail,
        dryRun: context.dryRun,
        maxNew: context.prLimit
    });
    for (const outcome of edited) {
        if (outcome.action === 'opened') log(`Opened ${outcome.pr.url} for the fixed branch ${outcome.branch}.`);
        if (outcome.action === 'would-open') log(`Dry run: would open a PR for the fixed branch ${outcome.branch}.`);
        if (outcome.action === 'skipped' && outcome.reason === 'limit') log(`${outcome.branch} is fixed and green; its PR opens in a later run ('new PRs per run' limit).`);
    }

    const heads = new Map((await client.listBranches(RENOVATE_BRANCH_PREFIX)).map(b => [b.name, b.sha]));
    const rows: PublishedRow[] = [];
    for (const result of results) {
        const row: PublishedRow = { branch: result.branch, decision: result.decision.decision, pr: '-', action: '' };
        rows.push(row);
        const head = heads.get(result.branch);
        if (!head) { row.action = 'branch deleted'; continue; }
        if (head !== result.sha) { row.action = 'branch moved since the check; next run reports'; continue; }

        const pr = await client.findPullRequest(result.branch);
        if (!pr || pr.state !== 'open') {
            row.action = result.decision.decision === 'BLOCKED' ? 'blocked, no PR' : 'no PR yet';
            continue;
        }
        row.pr = `#${pr.number}`;
        if (context.dryRun) { row.action = 'dry run: would comment'; continue; }

        try {
            if (result.decision.labels.length) await client.addLabels(pr.number, result.decision.labels);
            const report = fs.readFileSync(path.join(context.reportsDir, result.folder, 'report.md'), 'utf-8');
            await client.upsertComment(pr.number, REPORT_MARKER, report);
            row.action = `report posted${result.decision.labels.length ? `, labeled ${result.decision.labels.join(', ')}` : ''}`;
        } catch (error) {
            row.action = `could not post: ${(error as Error).message.slice(0, 120)}`;
        }
    }
    const dashboard = await updateDashboard(context, client, results, [...heads.keys()]);
    log(`Dependency Dashboard: ${dashboard}`);
    return { edited, rows, dashboard };
}

/** Rows for every checked branch that gets no PR: BLOCKED, or a check that could not run. */
export function dashboardRows(context: Pick<PipelineContext, 'buildUrl'>, results: CandidateResult[]): DashboardRow[] {
    return results
        .filter(r => getsNoPullRequest(r.decision))
        .map(r => ({
            branch: r.branch,
            decision: r.decision.decision,
            retry: r.decision.unknownReason === 'tool-failure',
            ...(r.decision.baselineProblem ? { problem: r.decision.baselineProblem } : {}),
            reasons: r.decision.reasons,
            reportUrl: artifactUrl(context, `${r.folder}/${r.remediation ? 'remediation/remediation-report.md' : 'report.md'}`)
        }));
}

async function updateDashboard(context: PipelineContext, client: ProviderClient, results: CandidateResult[], branches: string[]): Promise<string> {
    if (context.dryRun) return 'dry run, not updated';
    const checked = new Set(results.map(r => r.branch));
    const partial = branches.some(b => !checked.has(b));
    try {
        const issue = await client.findOpenIssue(DASHBOARD_TITLE);
        if (!issue) return `no open '${DASHBOARD_TITLE}' issue found`;
        let rows = dashboardRows(context, results);
        // A re-check of some branches updates only their rows; other rows stay until the next full run
        if (partial) {
            const previous = parseDashboardRows(await client.findComment(issue.number, DASHBOARD_MARKER, { target: 'issue' }));
            rows = mergeDashboardRows(previous, rows, checked, new Set(branches));
        }
        // Nothing blocked and nothing posted before: no need for a comment
        await client.upsertComment(issue.number, DASHBOARD_MARKER, renderDashboardComment(rows, { checkedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', jobUrl: context.jobUrl }), { target: 'issue', onlyUpdate: rows.length === 0 });
        return `${rows.length ? `${rows.length} update(s) without a PR listed` : 'nothing blocked'}${partial ? ' (re-checked branches updated)' : ''}: ${issue.url}`;
    } catch (error) {
        return `could not update: ${(error as Error).message.slice(0, 160)}`;
    }
}
