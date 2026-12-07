import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger';

export interface RenovateSettings {
    autoPr: boolean;
    autoMerge: boolean;
    /** Jenkins cron spec used by 'ruckus renovate automate' (e.g. '59 23 * * *') */
    cron: string;
}

export interface RuckusConfig {
    // naming: string;
    // featuresDirectory: string;
    includeTests: boolean;
    renovateProvider?: string;
    renovateRepoUrl?: string;
    renovate?: RenovateSettings;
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
                const r = userConfig.renovate;
                if (r && typeof r === 'object' && typeof r.autoPr === 'boolean' && typeof r.autoMerge === 'boolean' && typeof r.cron === 'string') {
                    validatedConfig.renovate = { autoPr: r.autoPr, autoMerge: r.autoMerge, cron: r.cron };
                } else {
                    logger.warning("Invalid 'renovate' block in ruckus.json. Expected { autoPr: boolean, autoMerge: boolean, cron: string }. Run 'ruckus renovate init' to regenerate it.");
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