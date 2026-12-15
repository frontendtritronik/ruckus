import { DEFAULT_BRANCH_LIMIT, DEFAULT_PR_HOURLY_LIMIT, RenovateSettings, effectiveGitAuthor, loadConfig } from '../config';
import { logger } from '../logger';
import { renovateEndpoint } from '../providers/api-base';
import { DEFAULT_CRON } from './cron';

export const RENOVATE_TIMEZONE = 'Asia/Jakarta';

// Pinned on purpose: '@latest' would change what scheduled Jenkins runs do without anyone reviewing it.
// Bump it deliberately, after checking the release notes, together with RENOVATE_MIN_NODE.
export const RENOVATE_VERSION = '45.25.3';
export const RENOVATE_PACKAGE = `renovate@${RENOVATE_VERSION}`;

// Renovate 45 declares "node": "^24.22.3 || ^26.13.1" and uses RegExp.escape (Node.js 24+)
export const RENOVATE_MIN_NODE = '24.22.3';
export const RENOVATE_MIN_NODE_MAJOR = 24;

function parseVersion(version: string): [number, number, number] {
    const [major = 0, minor = 0, patch = 0] = version.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0);
    return [major, minor, patch];
}

function isOlder(version: string, minimum: string): boolean {
    const a = parseVersion(version);
    const b = parseVersion(minimum);
    for (let i = 0; i < 3; i++) {
        if (a[i]! !== b[i]!) return a[i]! < b[i]!;
    }
    return false;
}

/** Returns an error message when the Node.js running ruckus (and so npx/Renovate) is too old, otherwise null. */
export function nodeVersionError(nodeVersion: string = process.versions.node): string | null {
    const major = parseVersion(nodeVersion)[0];
    // Node 26+ is also supported by Renovate; only versions below the Node 24 minimum are rejected
    if (major > RENOVATE_MIN_NODE_MAJOR || !isOlder(nodeVersion, RENOVATE_MIN_NODE)) return null;

    return `Renovate ${RENOVATE_VERSION} needs Node.js ${RENOVATE_MIN_NODE} or newer, but this machine runs Node.js v${nodeVersion}. ` +
        `Install the latest Node.js ${RENOVATE_MIN_NODE_MAJOR} (for example 'nvm install ${RENOVATE_MIN_NODE_MAJOR}' and 'nvm use ${RENOVATE_MIN_NODE_MAJOR}', or download it from nodejs.org) and run the command again.`;
}

export const DEFAULT_RENOVATE_SETTINGS: RenovateSettings = {
    cron: DEFAULT_CRON,
    branchLimit: DEFAULT_BRANCH_LIMIT,
    prHourlyLimit: DEFAULT_PR_HOURLY_LIMIT
};

/**
 * Reads the settings saved by 'ruckus renovate init' from ruckus.json.
 * Falls back to defaults (with a warning) so 'check' and 'automate' always agree.
 */
export function loadRenovateSettings(): RenovateSettings {
    const { renovate } = loadConfig();
    if (renovate) return renovate;

    logger.warning(
        `No Renovate settings found in ruckus.json. Using defaults (cron '${DEFAULT_CRON}', ` +
        `at most ${DEFAULT_BRANCH_LIMIT} open branches and ${DEFAULT_PR_HOURLY_LIMIT} new PRs per hour). ` +
        "Run 'ruckus renovate init' to customize them."
    );
    return { ...DEFAULT_RENOVATE_SETTINGS };
}

/**
 * When Renovate opens a PR for an update branch.
 * - 'immediate': as soon as the branch exists. Used until the gated Jenkins pipeline exists.
 * - 'status-success': only once every commit status on the branch is green (the v2 security gate).
 */
export type PrCreation = 'immediate' | 'status-success';

/**
 * The Renovate configuration that is handed to Renovate as global config (RENOVATE_CONFIG).
 * Nothing is committed to the target repository.
 *
 * There is intentionally no 'schedule': 'check' is an on-demand run, and for 'automate'
 * the Jenkins cron trigger decides when Renovate runs. Automerge is always off: every PR
 * is merged by a person.
 */
export function buildRenovateConfig(settings: RenovateSettings, prCreation: PrCreation = 'immediate'): Record<string, unknown> {
    return {
        extends: ['config:recommended'],
        timezone: RENOVATE_TIMEZONE,
        prCreation,
        automerge: false,
        branchConcurrentLimit: settings.branchLimit,
        prConcurrentLimit: settings.branchLimit,
        prHourlyLimit: settings.prHourlyLimit,
        // Renovate 45 migrates the old boolean form and logs "Config needs migrating" for it
        dependencyDashboard: { enabled: true },
        // Commit as a bot identity so a developer's fix commit on a renovate/* branch is recognised
        // and kept, even when the token belongs to that developer (see DEFAULT_RENOVATE_GIT_AUTHOR)
        gitAuthor: effectiveGitAuthor(settings)
    };
}

export interface RenovateEnvOptions {
    provider: string;
    host: string;
    baseBranch: string;
    settings: RenovateSettings;
    prCreation?: PrCreation;
}

/**
 * Environment variables (without the token) that make Renovate run without onboarding,
 * against a single base branch, using only the settings from ruckus.json.
 *
 * Shared by 'renovate check' (passed to the Renovate process) and 'renovate automate'
 * (written into the Jenkinsfile) so both always behave the same way.
 */
export function buildRenovateEnv(options: RenovateEnvOptions): Record<string, string> {
    const { provider, host, baseBranch, settings, prCreation } = options;

    const env: Record<string, string> = {
        RENOVATE_PLATFORM: provider
    };

    // Self-hosted GitLab, Gitea and GitHub Enterprise need the API address; github.com is Renovate's default
    const endpoint = renovateEndpoint(provider, host);
    if (endpoint) env.RENOVATE_ENDPOINT = endpoint;

    // The base branch is sent under both names. Renovate ignores the env variable name it does not know,
    // so this works before and after the baseBranches -> baseBranchPatterns rename.
    env.RENOVATE_BASE_BRANCH_PATTERNS = JSON.stringify([baseBranch]);
    env.RENOVATE_BASE_BRANCHES = JSON.stringify([baseBranch]);
    env.RENOVATE_ONBOARDING = 'false';
    env.RENOVATE_REQUIRE_CONFIG = 'optional';
    env.RENOVATE_CONFIG = JSON.stringify(buildRenovateConfig(settings, prCreation));
    env.LOG_LEVEL = 'debug';

    return env;
}
