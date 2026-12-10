/**
 * Opens PRs for Renovate branches that a developer fixed.
 *
 * Renovate never opens a PR for a branch someone else committed to ("Branch has been edited but found
 * no PR - skipping", verified on GitHub and GitLab 2026-12-10). With gated PR creation, a blocked update
 * has no PR, so after a developer pushes a fix and the gates turn green, nobody would open one.
 * This step does it. Renovate then finds the PR, leaves the developer's commit alone and only adds its
 * standard "Edited/Blocked" comment.
 */
import { ProviderClient, PullRequestInfo } from '../providers/client';

export const RUCKUS_STATUS_CONTEXTS = ['ruckus/dependency-impact', 'ruckus/cve-delta', 'ruckus/application'] as const;

export type EditedBranchOutcome =
    | { branch: string; action: 'opened'; pr: PullRequestInfo }
    | { branch: string; action: 'would-open' }
    /** has-pr: a PR is open; pr-closed: someone closed or merged an earlier PR, so it is not reopened */
    /** limit: the 'new PRs per run' limit was reached; the next run opens it */
    | { branch: string; action: 'skipped'; reason: 'has-pr' | 'pr-closed' | 'not-edited' | 'not-green' | 'limit' };

export interface EditedBranchOptions {
    baseBranch: string;
    /** Renovate's branch prefix, normally 'renovate/' */
    branchPrefix: string;
    /** Email of the identity Renovate commits as (gitAuthor) */
    botEmail: string;
    requiredContexts?: readonly string[];
    dryRun?: boolean;
    /** At most this many PRs per run (the 'new PRs per run' setting); the rest wait for the next run */
    maxNew?: number;
}

export function editedBranchPrTitle(branch: string, prefix: string): string {
    return `Update ${branch.slice(prefix.length)} (includes developer fix)`;
}

export function editedBranchPrBody(branch: string, sha: string): string {
    return [
        `Renovate created \`${branch}\` but its update was blocked by the Ruckus checks.`,
        `A developer then pushed a fix to the branch, and the checks now pass on \`${sha.slice(0, 7)}\`.`,
        '',
        'Renovate does not open PRs for branches people have edited, so Ruckus opened this one.',
        'Renovate will not rebase this branch by itself any more. To let Renovate recreate it from scratch',
        '(this discards the fix), tick its rebase/retry checkbox.',
        '',
        '_Opened by `ruckus renovate`._'
    ].join('\n');
}

export async function openPrsForEditedBranches(client: ProviderClient, options: EditedBranchOptions): Promise<EditedBranchOutcome[]> {
    const required = options.requiredContexts ?? RUCKUS_STATUS_CONTEXTS;
    const botEmail = options.botEmail.toLowerCase();
    const outcomes: EditedBranchOutcome[] = [];
    let opened = 0;

    for (const branch of await client.listBranches(options.branchPrefix)) {
        const existing = await client.findPullRequest(branch.name);
        if (existing) {
            outcomes.push({ branch: branch.name, action: 'skipped', reason: existing.state === 'open' ? 'has-pr' : 'pr-closed' });
            continue;
        }

        // The latest commit is Renovate's own: Renovate opens the PR itself once the statuses are green
        if ((await client.getCommitAuthorEmail(branch.sha)) === botEmail) {
            outcomes.push({ branch: branch.name, action: 'skipped', reason: 'not-edited' });
            continue;
        }

        const statuses = await client.getCommitStatuses(branch.sha);
        const green = required.every(context => statuses.some(s => s.context === context && s.state === 'success'));
        if (!green) {
            outcomes.push({ branch: branch.name, action: 'skipped', reason: 'not-green' });
            continue;
        }

        if (options.maxNew !== undefined && opened >= options.maxNew) {
            outcomes.push({ branch: branch.name, action: 'skipped', reason: 'limit' });
            continue;
        }
        opened++;

        if (options.dryRun) {
            outcomes.push({ branch: branch.name, action: 'would-open' });
            continue;
        }

        const pr = await client.createPullRequest({
            headBranch: branch.name,
            baseBranch: options.baseBranch,
            title: editedBranchPrTitle(branch.name, options.branchPrefix),
            body: editedBranchPrBody(branch.name, branch.sha)
        });
        outcomes.push({ branch: branch.name, action: 'opened', pr });
    }

    return outcomes;
}
