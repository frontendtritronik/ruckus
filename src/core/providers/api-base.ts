/**
 * REST API base addresses for the supported Git providers, derived from the repository host.
 *
 * Works for both hosted and self-hosted servers:
 *   github.com          -> https://api.github.com
 *   GitHub Enterprise   -> https://<host>/api/v3
 *   GitLab (any host)   -> https://<host>/api/v4
 *   Gitea (any host)    -> https://<host>/api/v1
 */

export const SUPPORTED_PROVIDERS = ['github', 'gitlab', 'gitea'] as const;
export type Provider = typeof SUPPORTED_PROVIDERS[number];

export function isSupportedProvider(value: unknown): value is Provider {
    return typeof value === 'string' && (SUPPORTED_PROVIDERS as readonly string[]).includes(value);
}

export function isGitHubDotCom(host: string): boolean {
    const h = host.toLowerCase();
    return h === 'github.com' || h === 'www.github.com';
}

/** Base address of the provider's REST API, without a trailing slash. */
export function apiBaseUrl(provider: string, host: string): string {
    switch (provider) {
        case 'github':
            return isGitHubDotCom(host) ? 'https://api.github.com' : `https://${host}/api/v3`;
        case 'gitlab':
            return `https://${host}/api/v4`;
        case 'gitea':
            return `https://${host}/api/v1`;
        default:
            throw new Error(`Unsupported provider '${provider}'. Supported: ${SUPPORTED_PROVIDERS.join(', ')}.`);
    }
}

/**
 * Value for Renovate's RENOVATE_ENDPOINT, or null when Renovate's built-in default is right (github.com).
 *
 * v1 only set this for Gitea, so Renovate always talked to gitlab.com even when the repository
 * was on a self-hosted GitLab.
 */
export function renovateEndpoint(provider: string, host: string): string | null {
    if (provider === 'github' && isGitHubDotCom(host)) return null;
    // Gitea keeps v1's exact value, which is known to work
    if (provider === 'gitea') return apiBaseUrl(provider, host);
    return `${apiBaseUrl(provider, host)}/`;
}
