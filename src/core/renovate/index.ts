import { RenovateSettings, loadConfig } from '../config';
import { logger } from '../logger';
import { DEFAULT_CRON } from './cron';

export const RENOVATE_TIMEZONE = 'Asia/Jakarta';

// Always resolve the newest Renovate: 'npx renovate' alone reuses whatever version was cached first,
// and Renovate versions that predate the baseBranches -> baseBranchPatterns rename ignore the base branch.
export const RENOVATE_PACKAGE = 'renovate@latest';

// Current Renovate uses RegExp.escape, which only exists in Node.js 24 and newer
export const RENOVATE_MIN_NODE_MAJOR = 24;

/** Returns an error message when the Node.js running ruckus (and so npx/Renovate) is too old, otherwise null. */
export function nodeVersionError(nodeVersion: string = process.versions.node): string | null {
    const major = Number(nodeVersion.split('.')[0]);
    if (Number.isNaN(major) || major >= RENOVATE_MIN_NODE_MAJOR) return null;

    return `Renovate needs Node.js ${RENOVATE_MIN_NODE_MAJOR} or newer (it uses RegExp.escape), but this machine runs Node.js v${nodeVersion}. ` +
        `Install Node.js ${RENOVATE_MIN_NODE_MAJOR} (for example 'nvm install ${RENOVATE_MIN_NODE_MAJOR}' and 'nvm use ${RENOVATE_MIN_NODE_MAJOR}', or download it from nodejs.org) and run the command again.`;
}

export const DEFAULT_RENOVATE_SETTINGS: RenovateSettings = {
    autoPr: true,
    autoMerge: false,
    cron: DEFAULT_CRON
};

/**
 * Reads the settings saved by 'ruckus renovate init' from ruckus.json.
 * Falls back to defaults (with a warning) so 'check' and 'automate' always agree.
 */
export function loadRenovateSettings(): RenovateSettings {
    const { renovate } = loadConfig();
    if (renovate) return renovate;

    logger.warning(
        "No Renovate settings found in ruckus.json. Using defaults (PRs created immediately, automerge off, " +
        `cron '${DEFAULT_CRON}'). Run 'ruckus renovate init' to customize them.`
    );
    return { ...DEFAULT_RENOVATE_SETTINGS };
}

/**
 * The Renovate configuration that is handed to Renovate as global config (RENOVATE_CONFIG).
 * Nothing is committed to the target repository.
 *
 * There is intentionally no 'schedule': 'check' is an on-demand run, and for 'automate'
 * the Jenkins cron trigger decides when Renovate runs.
 */
export function buildRenovateConfig(settings: RenovateSettings): Record<string, unknown> {
    return {
        extends: ['config:base'],
        timezone: RENOVATE_TIMEZONE,
        prCreation: settings.autoPr ? 'immediate' : 'not-pending',
        automerge: settings.autoMerge,
        dependencyDashboard: true
    };
}

export interface RenovateEnvOptions {
    provider: string;
    host: string;
    baseBranch: string;
    settings: RenovateSettings;
}

/**
 * Environment variables (without the token) that make Renovate run without onboarding,
 * against a single base branch, using only the settings from ruckus.json.
 *
 * Shared by 'renovate check' (passed to the Renovate process) and 'renovate automate'
 * (written into the Jenkinsfile) so both always behave the same way.
 */
export function buildRenovateEnv(options: RenovateEnvOptions): Record<string, string> {
    const { provider, host, baseBranch, settings } = options;

    const env: Record<string, string> = {
        RENOVATE_PLATFORM: provider
    };

    // Renovate needs to know the Gitea API address explicitly
    if (provider === 'gitea') {
        env.RENOVATE_ENDPOINT = `https://${host}/api/v1`;
    }

    // The base branch is sent under both names. Renovate ignores the env variable name it does not know,
    // so this works before and after the baseBranches -> baseBranchPatterns rename.
    env.RENOVATE_BASE_BRANCH_PATTERNS = JSON.stringify([baseBranch]);
    env.RENOVATE_BASE_BRANCHES = JSON.stringify([baseBranch]);
    env.RENOVATE_ONBOARDING = 'false';
    env.RENOVATE_REQUIRE_CONFIG = 'optional';
    env.RENOVATE_CONFIG = JSON.stringify(buildRenovateConfig(settings));
    env.LOG_LEVEL = 'debug';

    return env;
}
