/**
 * Read-only access to public release data on github.com: the Releases API and raw files
 * (raw.githubusercontent.com). One instance per run: results are cached per repository, and after a
 * rate-limit answer no further requests are made, so a run degrades to "release notes unavailable"
 * instead of failing.
 *
 * Without a token GitHub allows 60 API requests per hour per IP; with one, 5,000. In Jenkins the token
 * comes from the optional 'github-com-token-id' credential (RENOVATE_GITHUB_COM_TOKEN).
 */

export interface GitHubRelease {
    tagName: string;
    name: string;
    body: string;
    url: string;
    draft: boolean;
    prerelease: boolean;
}

export interface GitHubRepoRef {
    owner: string;
    repo: string;
}

/** 'https://github.com/owner/repo/...' -> { owner, repo }; null for other hosts. */
export function parseGitHubRepo(url: string | null | undefined): GitHubRepoRef | null {
    const match = String(url ?? '').match(/^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i);
    return match ? { owner: match[1]!, repo: match[2]! } : null;
}

export class GitHubReleaseSource {
    private readonly files = new Map<string, Promise<string | null>>();
    /** Set after GitHub answered with a rate limit; every later call fails fast */
    rateLimited = false;
    requests = 0;

    constructor(private readonly options: { token?: string; maxPages?: number; timeoutMs?: number; fetchImpl?: typeof fetch } = {}) {}

    private async get(url: string, accept: string): Promise<Response> {
        if (this.rateLimited) throw new Error('GitHub rate limit reached earlier in this run');
        this.requests++;
        const headers: Record<string, string> = { 'Accept': accept, 'User-Agent': 'ruckus-cli' };
        if (this.options.token) headers['Authorization'] = `Bearer ${this.options.token}`;
        const response = await (this.options.fetchImpl ?? fetch)(url, { headers, signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000) });
        if ((response.status === 403 || response.status === 429) && response.headers.get('x-ratelimit-remaining') === '0') {
            this.rateLimited = true;
            throw new Error(this.options.token
                ? 'GitHub rate limit reached'
                : "GitHub rate limit reached (60 requests per hour without a token). Add the 'github-com-token-id' credential, or set RENOVATE_GITHUB_COM_TOKEN locally.");
        }
        return response;
    }

    private readonly pages = new Map<string, { releases: GitHubRelease[]; done: boolean; loading?: Promise<void> }>();

    /**
     * Releases newest first (drafts skipped), loading pages only until 'enough' is true for a loaded
     * release (e.g. "older than the version we update from") or the page limit is reached.
     * Pages are cached, so packages of one monorepo share the requests.
     */
    async listReleases(ref: GitHubRepoRef, enough: (release: GitHubRelease) => boolean = () => false): Promise<GitHubRelease[]> {
        const key = `${ref.owner}/${ref.repo}`.toLowerCase();
        let state = this.pages.get(key);
        if (!state) {
            state = { releases: [], done: false };
            this.pages.set(key, state);
        }
        const maxPages = this.options.maxPages ?? 20;
        while (!state.done && !state.releases.some(enough)) {
            if (!state.loading) {
                const page = Math.floor(state.releases.length / 100) + 1;
                const current = state;
                current.loading = (async () => {
                    try {
                        const response = await this.get(`https://api.github.com/repos/${ref.owner}/${ref.repo}/releases?per_page=100&page=${page}`, 'application/vnd.github+json');
                        if (response.status === 404) { current.done = true; return; }
                        if (!response.ok) throw new Error(`GitHub releases for ${key}: HTTP ${response.status}`);
                        const batch = await response.json() as any[];
                        for (const r of batch) {
                            current.releases.push({ tagName: String(r.tag_name ?? ''), name: String(r.name ?? ''), body: String(r.body ?? ''), url: String(r.html_url ?? ''), draft: !!r.draft, prerelease: !!r.prerelease });
                        }
                        // Drafts still count for paging; they are filtered out below
                        if (batch.length < 100 || page >= maxPages) current.done = true;
                    } finally {
                        current.loading = undefined;
                    }
                })();
            }
            await state.loading;
        }
        return state.releases.filter(r => !r.draft);
    }

    /** Raw file content at a branch/tag ('HEAD' = default branch), or null when it does not exist. */
    rawFile(ref: GitHubRepoRef, gitRef: string, path: string): Promise<string | null> {
        const url = `https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${gitRef}/${path.replace(/^\/+/, '')}`;
        let pending = this.files.get(url);
        if (!pending) {
            pending = (async () => {
                // raw.githubusercontent.com is not rate-limited like the API, but shares the guard
                const response = await this.get(url, 'text/plain');
                if (response.status === 404) return null;
                if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
                return response.text();
            })();
            this.files.set(url, pending);
        }
        return pending;
    }
}

/** 'https://github.com/o/r/blob/<ref>/<path>' -> { ref, path } for links to files in the same repository. */
export function parseBlobLink(url: string, repo: GitHubRepoRef): { gitRef: string; path: string } | null {
    const prefix = `https://github.com/${repo.owner}/${repo.repo}/blob/`.toLowerCase();
    if (!url.toLowerCase().startsWith(prefix)) return null;
    const [gitRef, ...rest] = url.slice(prefix.length).split('#')[0]!.split('/');
    return gitRef && rest.length ? { gitRef, path: rest.join('/') } : null;
}
