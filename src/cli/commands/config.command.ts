import * as fs from 'fs';
import * as path from 'path';
import { loadConfig } from '../../core/config';
import { resolveRules } from '../../core/convention';
import { handleError } from '../../core/errors';
import { logger } from '../../core/logger';

const LABEL_WIDTH = 20;

export function runConfigCommand(): void {
    try {
        const hasConfigFile = fs.existsSync(path.join(process.cwd(), 'ruckus.json'));
        const config = loadConfig();

        console.log('\nConfiguration\n');

        if (!hasConfigFile) {
            console.log('No ruckus.json found in this directory. Showing defaults.\n');
        }

        console.log('Include Tests'.padEnd(LABEL_WIDTH) + config.includeTests);
        if (config.renovateProvider) {
            console.log('Renovate Provider'.padEnd(LABEL_WIDTH) + config.renovateProvider);
        }
        if (config.renovateRepoUrl) {
            console.log('Renovate URL'.padEnd(LABEL_WIDTH) + config.renovateRepoUrl);
        }
        if (config.renovate) {
            console.log('Branch Limit'.padEnd(LABEL_WIDTH) + config.renovate.branchLimit);
            console.log('PRs Per Hour'.padEnd(LABEL_WIDTH) + config.renovate.prHourlyLimit);
            console.log('Jenkins Cron'.padEnd(LABEL_WIDTH) + config.renovate.cron);
        }
        if (config.sonarqube) {
            console.log('SonarQube URL'.padEnd(LABEL_WIDTH) + config.sonarqube.url);
            console.log('SonarQube Project'.padEnd(LABEL_WIDTH) + config.sonarqube.projectKey);
        }

        printRules(config.rules);

        console.log('');

        logger.success('Project config retrieved successfully.');

    } catch (error) {
        handleError(error as Error);
    }
}

// Shows the rules 'ruckus check convention' will actually enforce (rules set to 'off' are hidden)
function printRules(configRules: unknown): void {
    const { rules, usingDefaults, configured, unknown, invalid } = resolveRules(configRules);
    const enabled = Object.entries(rules).filter(([, severity]) => severity !== 'off');

    const source = usingDefaults ? 'defaults, no rules set in ruckus.json' : 'ruckus.json';
    console.log(`\nConvention Rules (${enabled.length} enabled, ${source})\n`);

    if (enabled.length === 0) {
        console.log('  All rules are off.');
    }

    const nameWidth = Math.max(...enabled.map(([rule]) => rule.length), 0) + 2;
    for (const [rule, severity] of enabled) {
        // With a partial rules block, mark the entries that fall back to the default
        const tag = !usingDefaults && !configured.has(rule) ? '  (default)' : '';
        console.log('  ' + rule.padEnd(nameWidth) + severity + tag);
    }

    for (const rule of unknown) {
        logger.warning(`Unknown rule '${rule}' in ruckus.json. It has no effect.`);
    }
    for (const { rule, value } of invalid) {
        logger.warning(`Invalid severity ${JSON.stringify(value)} for rule '${rule}' in ruckus.json. Expected 'error', 'warning' or 'off'. Ignored.`);
    }
}
