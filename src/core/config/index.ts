import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger';

/**
 * Settings saved by 'ruckus renovate init'.
 *
 * There is no autoPr or autoMerge: Renovate always opens PRs by itself and never automerges.
 * Older ruckus.json files that still contain those keys keep loading; the keys are ignored
 * and dropped the next time 'init' saves.
 */
export interface RenovateSettings {
    /** Jenkins cron spec used by 'ruckus renovate automate' (e.g. '59 23 * * *') */
    cron: string;
    /** Maximum number of open Renovate update branches (Renovate's branchConcurrentLimit and prConcurrentLimit) */
    branchLimit: number;
    /** Maximum number of new PRs Renovate opens per hour, which is per run for daily schedules (prHourlyLimit) */
    prHourlyLimit: number;
    /**
     * Optional override of the identity Renovate commits as ('Name <email>'). Not asked by 'init':
     * the default works everywhere unless a server rejects unknown commit emails (e.g. GitLab push rules).
     */
    gitAuthor?: string;
}

export const DEFAULT_BRANCH_LIMIT = 10;
export const DEFAULT_PR_HOURLY_LIMIT = 2;

/**
 * The identity Renovate commits as. It must differ from every developer: Renovate treats a branch as
 * "edited by a person" only when a commit's author differs from this, and otherwise force-pushes over
 * the developer's fix. With Renovate's default, commits are made as the token owner, who is usually
 * also a developer, so their fixes were silently deleted (verified on GitLab, 2026-12-10).
 */
export const DEFAULT_RENOVATE_GIT_AUTHOR = 'Ruckus Renovate Bot <renovate-bot@ruckus.local>';

const GIT_AUTHOR_PATTERN = /^[^<>]+ <[^<>\s@]+@[^<>\s]+>$/;

export function isValidGitAuthor(value: unknown): value is string {
    return typeof value === 'string' && GIT_AUTHOR_PATTERN.test(value.trim());
}

/** Email part of a 'Name <email>' identity, lower-cased. */
export function gitAuthorEmail(identity: string): string {
    const match = identity.match(/<([^>]+)>/);
    return (match?.[1] ?? identity).trim().toLowerCase();
}

export function effectiveGitAuthor(settings: Pick<RenovateSettings, 'gitAuthor'>): string {
    return settings.gitAuthor ?? DEFAULT_RENOVATE_GIT_AUTHOR;
}

/** A whole number of at least 1, used for the Renovate branch and PR limits. */
export function isValidLimit(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/**
 * Validates the 'renovate' block of ruckus.json. Returns null when it cannot be used.
 * Only 'cron' is required: missing limits fall back to the defaults, and the removed
 * 'autoPr' / 'autoMerge' keys of older files are ignored.
 */
export function parseRenovateSettings(raw: unknown): { settings: RenovateSettings | null; problems: string[] } {
    const problems: string[] = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { settings: null, problems: ["Expected an object with at least a 'cron' string."] };
    }

    const r = raw as Record<string, unknown>;
    if (typeof r.cron !== 'string' || !r.cron.trim()) {
        return { settings: null, problems: ["Missing 'cron' string."] };
    }

    const limit = (key: 'branchLimit' | 'prHourlyLimit', fallback: number): number => {
        if (!(key in r)) return fallback;
        if (isValidLimit(r[key])) return r[key];
        problems.push(`'${key}' must be a whole number of at least 1. Using the default: ${fallback}.`);
        return fallback;
    };

    const settings: RenovateSettings = {
        cron: r.cron.trim(),
        branchLimit: limit('branchLimit', DEFAULT_BRANCH_LIMIT),
        prHourlyLimit: limit('prHourlyLimit', DEFAULT_PR_HOURLY_LIMIT)
    };

    if ('gitAuthor' in r) {
        if (isValidGitAuthor(r.gitAuthor)) {
            settings.gitAuthor = r.gitAuthor.trim();
        } else {
            problems.push(`'gitAuthor' must look like 'Name <email@example.com>'. Using the default: ${DEFAULT_RENOVATE_GIT_AUTHOR}.`);
        }
    }

    return { settings, problems };
}

export interface RuckusConfig {
    // naming: string;
    // featuresDirectory: string;
    includeTests: boolean;
    renovateProvider?: string;
    renovateRepoUrl?: string;
    renovate?: RenovateSettings;
    sonarqube?: { url: string; projectKey: string };
    /** Raw 'rules' block for 'ruckus check convention'; resolve it with resolveRules() */
    rules?: Record<string, unknown>;
}

const defaultConfig: RuckusConfig = {
    // naming: 'kebab-case',
    // featuresDirectory: 'src/features',
    includeTests: true
};

export function loadConfig(): RuckusConfig {
    const configPath = path.join(process.cwd(), 'ruckus.json');
    // const configPath = path.join(__dirname, '../../../ruckus.json');

    if (!fs.existsSync(configPath)) {
        return { ...defaultConfig };
    }

    try {
        const fileContent = fs.readFileSync(configPath, 'utf-8');
        const userConfig = JSON.parse(fileContent);
        
        const validatedConfig = { ...defaultConfig };

        if (typeof userConfig === 'object' && userConfig !== null) {
            // Validate 'naming'
            // if ('naming' in userConfig) {
            //     if (typeof userConfig.naming === 'string') {
            //         validatedConfig.naming = userConfig.naming;
            //     } else {
            //         logger.warning(`Invalid type for 'naming' in ruckus.json. Expected string. Using default: '${defaultConfig.naming}'`);
            //     }
            // }

            // // Validate 'featuresDirectory'
            // if ('featuresDirectory' in userConfig) {
            //     if (typeof userConfig.featuresDirectory === 'string') {
            //         validatedConfig.featuresDirectory = userConfig.featuresDirectory;
            //     } else {
            //         logger.warning(`Invalid type for 'featuresDirectory' in ruckus.json. Expected string. Using default: '${defaultConfig.featuresDirectory}'`);
            //     }
            // }

            // Validate 'includeTests'
            if ('includeTests' in userConfig) {
                if (typeof userConfig.includeTests === 'boolean') {
                    validatedConfig.includeTests = userConfig.includeTests;
                } else {
                    logger.warning(`Invalid type for 'includeTests' in ruckus.json. Expected boolean. Using default: ${defaultConfig.includeTests}`);
                }
            }

            // Validate optional Renovate fields
            if ('renovateProvider' in userConfig && typeof userConfig.renovateProvider === 'string') {
                validatedConfig.renovateProvider = userConfig.renovateProvider;
            }
            if ('renovateRepoUrl' in userConfig && typeof userConfig.renovateRepoUrl === 'string') {
                validatedConfig.renovateRepoUrl = userConfig.renovateRepoUrl;
            }
            if ('renovate' in userConfig) {
                const { settings, problems } = parseRenovateSettings(userConfig.renovate);
                if (settings) {
                    validatedConfig.renovate = settings;
                    for (const problem of problems) logger.warning(`ruckus.json 'renovate': ${problem}`);
                } else {
                    logger.warning(`Invalid 'renovate' block in ruckus.json. ${problems.join(' ')} Run 'ruckus renovate init' to regenerate it.`);
                }
            }
            if ('sonarqube' in userConfig) {
                const sonar = userConfig.sonarqube;
                if (sonar && typeof sonar === 'object' && !Array.isArray(sonar)
                    && typeof sonar.url === 'string' && /^https?:\/\/[^/]+/i.test(sonar.url)
                    && typeof sonar.projectKey === 'string' && sonar.projectKey.trim()) {
                    validatedConfig.sonarqube = { url: sonar.url.replace(/\/+$/, ''), projectKey: sonar.projectKey.trim() };
                } else {
                    logger.warning("Invalid 'sonarqube' block in ruckus.json. Run 'ruckus sonarqube init' to configure it.");
                }
            }
            if ('rules' in userConfig) {
                const r = userConfig.rules;
                if (r && typeof r === 'object' && !Array.isArray(r)) {
                    validatedConfig.rules = r;
                } else {
                    logger.warning("Invalid 'rules' block in ruckus.json. Expected an object of rule names to 'error' | 'warning' | 'off'. Using default rules.");
                }
            }
        }

        return validatedConfig;

    } catch (error) {
        if (error instanceof SyntaxError) {
            throw new Error(`Invalid JSON format in ruckus.json. Please check your syntax.\nDetails: ${error.message}`);
        }
        throw new Error(`Failed to read ruckus.json: ${error}`);
    }
}

export function updateConfig(newValues: Partial<RuckusConfig>): void {
    const configPath = path.join(process.cwd(), 'ruckus.json');
    const currentConfig = loadConfig();

    // Keep keys this module does not validate (e.g. 'rules', 'naming') instead of dropping them on save
    let rawConfig: Record<string, unknown> = {};
    if (fs.existsSync(configPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                rawConfig = parsed;
            }
        } catch {
            // loadConfig() above already reports invalid JSON
        }
    }

    const updatedConfig = { ...rawConfig, ...currentConfig, ...newValues };
    fs.writeFileSync(configPath, JSON.stringify(updatedConfig, null, 2));
}
