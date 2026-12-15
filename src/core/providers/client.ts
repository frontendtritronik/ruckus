/**
 * Provider operations used by the gated Renovate pipeline (Ruckus Renovate v2), implemented for
 * GitHub, GitLab and Gitea (hosted or self-hosted).
 *
 * Every method throws ProviderError on an HTTP failure; callers decide whether that is fatal.
 * Tokens are only ever sent in headers and never appear in error messages.
 */
import { Provider, apiBaseUrl, isSupportedProvider } from './api-base';

/** Ruckus' own commit-status states, mapped to each provider's names. */
export type CommitState = 'pending' | 'success' | 'failure';

export interface CommitStatus {
    context: string;
    state: CommitState;
    description: string;
    /** When the provider last changed it (ISO 8601), when it says */
    updatedAt?: string;
}

export interface BranchInfo {
    name: string;
    sha: string;
}

export interface PullRequestInfo {
    /** GitHub/Gitea PR number, GitLab MR iid */
    number: number;
    url: string;
    title: string;
    headBranch: string;
    baseBranch: string;
    state: 'open' | 'closed' | 'merged';
}

export interface ProviderClient {
    readonly provider: Provider;
    listBranches(prefix: string): Promise<BranchInfo[]>;
    /** Author email of a commit, lower-cased */
    getCommitAuthorEmail(sha: string): Promise<string>;
    getCommitStatuses(sha: string): Promise<CommitStatus[]>;
    setCommitStatus(sha: string, status: CommitStatus & { targetUrl?: string }): Promise<void>;
    /** The newest PR/MR from this branch in any state (open, closed or merged), or null */
    findPullRequest(headBranch: string): Promise<PullRequestInfo | null>;
    createPullRequest(input: { headBranch: string; baseBranch: string; title: string; body: string }): Promise<PullRequestInfo>;
    addLabels(prNumber: number, labels: string[]): Promise<void>;
    /**
     * Creates the comment, or updates the earlier one that contains the same marker (one report per PR).
     * target 'issue' comments on an issue instead of a PR/MR (differs on GitLab). With onlyUpdate, nothing
     * is created when no earlier comment exists.
     */
    upsertComment(number: number, marker: string, body: string, options?: { target?: 'pr' | 'issue'; onlyUpdate?: boolean }): Promise<void>;
    /** Body of the earlier comment that contains the marker, or null */
    findComment(number: number, marker: string, options?: { target?: 'pr' | 'issue' }): Promise<string | null>;
    /** Number and URL of the open issue with exactly this title (e.g. Renovate's 'Dependency Dashboard'), or null */
    findOpenIssue(title: string): Promise<{ number: number; url: string } | null>;
}

export class ProviderError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
        this.name = 'ProviderError';
    }
}

export function authHeaders(provider: string, token: string): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'ruckus-cli'
    };
    if (provider === 'github') {
        headers['Authorization'] = `Bearer ${token}`;
        headers['Accept'] = 'application/vnd.github+json';
    } else if (provider === 'gitea') {
        headers['Authorization'] = `token ${token}`;
    } else if (provider === 'gitlab') {
        headers['PRIVATE-TOKEN'] = token;
    }
    return headers;
}

// GitHub/Gitea status names; GitLab uses 'failed' instead of 'failure'
const GITLAB_STATE: Record<CommitState, string> = { pending: 'pending', success: 'success', failure: 'failed' };

function fromProviderState(state: string): CommitState {
    if (state === 'success') return 'success';
    if (state === 'pending' || state === 'running' || state === 'created' || state === 'warning') return 'pending';
    return 'failure'; // failure, failed, error, canceled, skipped
}

const MAX_PAGES = 20;
// Provider descriptions are short (GitHub: 140 characters)
const MAX_DESCRIPTION = 140;

/** HTTP statuses worth retrying: rate limits and server errors (GitHub's secondary rate limit answers 403) */
export function isTransientStatus(status: number, body = ''): boolean {
    return status === 429 || status >= 500 || (status === 403 && /secondary rate limit|abuse/i.test(body));
}

export function createProviderClient(options: {
    provider: string;
    host: string;
    repo: string;
    token: string;
    /** Delay before retry n (1-based), in ms; tests pass () => 0 */
    retryDelay?: (attempt: number) => number;
    fetchImpl?: typeof fetch;
}): ProviderClient {
    const { provider, host, repo, token } = options;
    const doFetch = options.fetchImpl ?? fetch;
    const retryDelay = options.retryDelay ?? ((attempt: number) => 1000 * 2 ** attempt);
    const RETRIES = 3;
    if (!isSupportedProvider(provider)) throw new Error(`Unsupported provider '${provider}'.`);

    const api = apiBaseUrl(provider, host);
    const headers = authHeaders(provider, token);
    const project = `/projects/${encodeURIComponent(repo)}`;
    const repoPath = `/repos/${repo}`;

    /**
     * Reads, and writes that are safe to repeat (commit statuses), retry transient failures. Creating PRs,
     * comments or labels does not: a request that failed on the way back may have succeeded.
     */
    async function request<T>(method: string, path: string, body?: unknown, options: { retry?: boolean } = {}): Promise<T> {
        const retry = options.retry ?? method === 'GET';
        let response: Response | undefined;
        for (let attempt = 0; ; attempt++) {
            try {
                response = await doFetch(`${api}${path}`, {
                    method,
                    headers,
                    body: body === undefined ? undefined : JSON.stringify(body)
                });
            } catch (error) {
                if (!retry || attempt >= RETRIES) throw new ProviderError(`${provider} API ${method} ${path} failed: ${(error as Error).message}`, 0);
                await new Promise(resolve => setTimeout(resolve, retryDelay(attempt + 1)));
                continue;
            }
            if (response.ok) break;
            let detail = '';
            try { detail = (await response.text()).slice(0, 300); } catch { /* ignore */ }
            if (retry && attempt < RETRIES && isTransientStatus(response.status, detail)) {
                await new Promise(resolve => setTimeout(resolve, retryDelay(attempt + 1)));
                continue;
            }
            throw new ProviderError(`${provider} API ${method} ${path} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`, response.status);
        }
        if (response.status === 204) return undefined as T;
        const text = await response.text();
        return (text ? JSON.parse(text) : undefined) as T;
    }

    async function paged<T>(path: string, pageSize = 100): Promise<T[]> {
        const all: T[] = [];
        const separator = path.includes('?') ? '&' : '?';
        // Gitea caps page size at 50
        const size = provider === 'gitea' ? Math.min(pageSize, 50) : pageSize;
        const sizeParam = provider === 'gitea' ? 'limit' : 'per_page';
        for (let page = 1; page <= MAX_PAGES; page++) {
            const batch = await request<T[]>('GET', `${path}${separator}${sizeParam}=${size}&page=${page}`);
            if (!Array.isArray(batch) || batch.length === 0) break;
            all.push(...batch);
            if (batch.length < size) break;
        }
        return all;
    }

    const toPr = (raw: any): PullRequestInfo => provider === 'gitlab'
        ? {
            number: raw.iid, url: raw.web_url, title: raw.title, headBranch: raw.source_branch, baseBranch: raw.target_branch,
            state: raw.state === 'merged' ? 'merged' : raw.state === 'opened' ? 'open' : 'closed'
        }
        : {
            number: raw.number, url: raw.html_url, title: raw.title, headBranch: raw.head?.ref, baseBranch: raw.base?.ref,
            state: raw.state === 'open' ? 'open' : (raw.merged || raw.merged_at) ? 'merged' : 'closed'
        };

    return {
        provider,

        async listBranches(prefix) {
            const raw = provider === 'gitlab'
                ? await paged<any>(`${project}/repository/branches?search=${encodeURIComponent(`^${prefix}`)}`)
                : await paged<any>(`${repoPath}/branches`);
            return raw
                .filter(b => typeof b.name === 'string' && b.name.startsWith(prefix))
                // GitHub: commit.sha, GitLab/Gitea: commit.id
                .map(b => ({ name: b.name, sha: b.commit?.sha ?? b.commit?.id }));
        },

        async getCommitAuthorEmail(sha) {
            if (provider === 'gitlab') {
                const c = await request<any>('GET', `${project}/repository/commits/${sha}`);
                return String(c.author_email ?? '').toLowerCase();
            }
            const path = provider === 'github' ? `${repoPath}/commits/${sha}` : `${repoPath}/git/commits/${sha}`;
            const c = await request<any>('GET', path);
            return String(c.commit?.author?.email ?? '').toLowerCase();
        },

        async getCommitStatuses(sha) {
            if (provider === 'gitlab') {
                const raw = await paged<any>(`${project}/repository/commits/${sha}/statuses`);
                return raw.map(s => ({ context: s.name, state: fromProviderState(s.status), description: s.description ?? '', updatedAt: s.finished_at ?? s.started_at ?? s.created_at ?? undefined }));
            }
            // Newest first; keep only the latest status per context
            const raw = await paged<any>(`${repoPath}/commits/${sha}/statuses`);
            const latest = new Map<string, CommitStatus>();
            for (const s of raw) {
                if (!latest.has(s.context)) latest.set(s.context, { context: s.context, state: fromProviderState(s.state ?? s.status), description: s.description ?? '', updatedAt: s.updated_at ?? s.created_at ?? undefined });
            }
            return [...latest.values()];
        },

        async setCommitStatus(sha, status) {
            const description = status.description.length > MAX_DESCRIPTION
                ? `${status.description.slice(0, MAX_DESCRIPTION - 1)}…`
                : status.description;
            if (provider === 'gitlab') {
                await request('POST', `${project}/statuses/${sha}`, {
                    state: GITLAB_STATE[status.state],
                    name: status.context,
                    description,
                    ...(status.targetUrl ? { target_url: status.targetUrl } : {})
                }, { retry: true });
                return;
            }
            await request('POST', `${repoPath}/statuses/${sha}`, {
                state: status.state,
                context: status.context,
                description,
                ...(status.targetUrl ? { target_url: status.targetUrl } : {})
            }, { retry: true });
        },

        async findPullRequest(headBranch) {
            if (provider === 'gitlab') {
                const raw = await request<any[]>('GET', `${project}/merge_requests?state=all&order_by=created_at&sort=desc&source_branch=${encodeURIComponent(headBranch)}`);
                return raw.length ? toPr(raw[0]) : null;
            }
            if (provider === 'github') {
                const owner = repo.split('/')[0];
                const raw = await request<any[]>('GET', `${repoPath}/pulls?state=all&sort=created&direction=desc&head=${encodeURIComponent(`${owner}:${headBranch}`)}`);
                return raw.length ? toPr(raw[0]) : null;
            }
            // Gitea cannot filter by head branch: scan, newest first
            const raw = await paged<any>(`${repoPath}/pulls?state=all&sort=newest`, 50);
            const match = raw.find(pr => pr.head?.ref === headBranch);
            return match ? toPr(match) : null;
        },

        async createPullRequest({ headBranch, baseBranch, title, body }) {
            if (provider === 'gitlab') {
                return toPr(await request<any>('POST', `${project}/merge_requests`, {
                    source_branch: headBranch, target_branch: baseBranch, title, description: body
                }));
            }
            return toPr(await request<any>('POST', `${repoPath}/pulls`, { head: headBranch, base: baseBranch, title, body }));
        },

        async addLabels(prNumber, labels) {
            if (labels.length === 0) return;
            if (provider === 'gitlab') {
                // GitLab creates missing labels by itself
                await request('PUT', `${project}/merge_requests/${prNumber}`, { add_labels: labels.join(',') });
                return;
            }
            if (provider === 'github') {
                // GitHub creates missing labels by itself
                await request('POST', `${repoPath}/issues/${prNumber}/labels`, { labels });
                return;
            }
            // Gitea needs label IDs and does not create labels on the fly
            const existing = await paged<any>(`${repoPath}/labels`, 50);
            const ids: number[] = [];
            for (const name of labels) {
                let label = existing.find(l => l.name === name);
                if (!label) label = await request<any>('POST', `${repoPath}/labels`, { name, color: '#e4e669' });
                ids.push(label.id);
            }
            await request('POST', `${repoPath}/issues/${prNumber}/labels`, { labels: ids });
        },

        async upsertComment(number, marker, body, options = {}) {
            const text = body.includes(marker) ? body : `${marker}\n${body}`;
            if (provider === 'gitlab') {
                const kind = options.target === 'issue' ? 'issues' : 'merge_requests';
                const notes = await paged<any>(`${project}/${kind}/${number}/notes?sort=asc`);
                const previous = notes.find(n => typeof n.body === 'string' && n.body.includes(marker));
                if (previous) await request('PUT', `${project}/${kind}/${number}/notes/${previous.id}`, { body: text });
                else if (!options.onlyUpdate) await request('POST', `${project}/${kind}/${number}/notes`, { body: text });
                return;
            }
            // GitHub and Gitea: PRs are issues, so both use the issue comment API
            const comments = await paged<any>(`${repoPath}/issues/${number}/comments`, provider === 'gitea' ? 50 : 100);
            const previous = comments.find(c => typeof c.body === 'string' && c.body.includes(marker));
            if (previous) await request('PATCH', `${repoPath}/issues/comments/${previous.id}`, { body: text });
            else if (!options.onlyUpdate) await request('POST', `${repoPath}/issues/${number}/comments`, { body: text });
        },

        async findComment(number, marker, options = {}) {
            const raw = provider === 'gitlab'
                ? await paged<any>(`${project}/${options.target === 'issue' ? 'issues' : 'merge_requests'}/${number}/notes?sort=asc`)
                : await paged<any>(`${repoPath}/issues/${number}/comments`, provider === 'gitea' ? 50 : 100);
            const match = raw.find(c => typeof c.body === 'string' && c.body.includes(marker));
            return match ? match.body : null;
        },

        async findOpenIssue(title) {
            const query = encodeURIComponent(title);
            const raw = provider === 'gitlab'
                ? await paged<any>(`${project}/issues?state=opened&in=title&search=${query}`)
                : provider === 'gitea'
                    ? await paged<any>(`${repoPath}/issues?state=open&type=issues&q=${query}`, 50)
                    : await paged<any>(`${repoPath}/issues?state=open`);
            const match = raw.find(i => i.title === title && !i.pull_request);
            if (!match) return null;
            return provider === 'gitlab' ? { number: match.iid, url: match.web_url } : { number: match.number, url: match.html_url };
        }
    };
}
