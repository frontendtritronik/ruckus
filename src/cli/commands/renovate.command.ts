import * as fs from 'fs';
import * as path from 'path';
import prompts from 'prompts';
import { execSync } from 'child_process';
import { logger } from '../../core/logger';
import { handleError } from '../../core/errors';
import { updateConfig, loadConfig } from '../../core/config';
import { stripJsonComments } from '../../core/doctor'; 
import { getSecureToken, saveSecureToken, validateToken } from '../../core/credentials';
import { RENOVATE_PACKAGE, RENOVATE_TIMEZONE, buildRenovateEnv, loadRenovateSettings, nodeVersionError } from '../../core/renovate';
import { DEFAULT_CRON, WEEKDAYS, cronError, dailyCron, describeCron, hourlyCron, parseTime, weeklyCron } from '../../core/renovate/cron';
import { JENKINS_NODEJS_TOOL, WORKING_BRANCH, checkIdempotency, createBranch, createPullRequest, deleteBranch, generateJenkinsfile, listRenovatePullRequests, pushFileViaAPI, resolveDevBranch, resolveRepoContext } from '../../core/automate';

export async function runRenovateCommand(args: string[]): Promise<void> {
    const subCommand = args[0];

    if (subCommand === 'init') {
        await handleInit(args);
    } else if (subCommand === 'check') {
        await handleCheck();
    } else if (subCommand === 'automate') {
        await handleJenkins();
    } else if (subCommand === 'info') {
        handleInfo();
    } else {
        handleError("Unknown renovate command. Try 'ruckus renovate init', 'check', 'automate' or 'info'");
    }
}

async function handleInit(args: string[]) {
    // 1. Ekstrak Provider dari flag jika ada
    let providerArg: string | undefined;
    const providerFlagIndex = args.indexOf('--provider');
    if (providerFlagIndex > -1) {
        const nextArg = args[providerFlagIndex + 1];
        if (nextArg) {
            providerArg = nextArg.toLowerCase();
        }
    }

    console.log(''); 

    // 2. Tanya Provider jika belum lewat flag
    let provider = providerArg;
    if (provider !== 'github' && provider !== 'gitea') {
        const provResponse = await prompts({
            type: 'select',
            name: 'provider',
            message: 'Select Git provider:',
            choices: [
                { title: 'GitHub', value: 'github' },
                { title: 'Gitea', value: 'gitea' },
                { title: 'GitLab', value: 'gitlab' }
            ]
        });
        provider = provResponse.provider;
        if (!provider) process.exit(1); // User CTRL+C
    }

    // 3. Tanya URL Repository
    const urlResponse = await prompts({
        type: 'text',
        name: 'repoUrl',
        message: 'Repository URL:'
    });
    const repoUrl = urlResponse.repoUrl;
    if (!repoUrl) process.exit(1);

    // Parse URL untuk mendapatkan host (dibutuhkan untuk validasi Gitea)
    const urlMatch = repoUrl.match(/https?:\/\/([^/]+)\/([^/]+)\/([^/]+)/);
    const host = urlMatch ? urlMatch[1] : (provider === 'github' ? 'github.com' : '');

    // 4. Kredensial dan Validasi
    let token = getSecureToken(provider);
    let shouldConfigureToken = false;

    if (token) {
        console.log(`\n✓ ${provider} automation credential found.`);
        const changeCred = await prompts({
            type: 'confirm',
            name: 'change',
            message: 'Do you want to change the configured credential?',
            initial: false
        });
        if (changeCred.change === undefined) process.exit(1);
        shouldConfigureToken = changeCred.change;
    } else {
        console.log(`\n! ${provider} automation credential is not configured.\n`);
        const configCred = await prompts({
            type: 'confirm',
            name: 'configure',
            message: 'Configure credential now?',
            initial: true
        });
        if (configCred.configure === undefined) process.exit(1);
        shouldConfigureToken = configCred.configure;
    }

    if (shouldConfigureToken) {
        const tokenResponse = await prompts({
            type: 'password',
            name: 'token',
            message: `Enter ${provider} access token:`
        });
        token = tokenResponse.token;

        if (token) {
            // Validasi API
            const isValid = await validateToken(provider, token, host);
            if (isValid) {
                console.log('\n✓ Credential validated');
                const saved = saveSecureToken(provider, token);
                if (saved) {
                    logger.success('Credential stored securely');
                } else {
                    logger.error('Failed to store credential securely.');
                }
            } else {
                handleError('Credential validation failed. Please check your token and permissions.');
            }
        } else {
            console.log('Token configuration skipped.');
        }
    }

    console.log('');

    console.log(''); 

    // 5. Existing settings
    if (loadConfig().renovate) {
        const overwrite = await prompts({
            type: 'confirm',
            name: 'confirm',
            message: 'Renovate settings already exist in ruckus.json. Overwrite?',
            initial: false
        });
        if (!overwrite.confirm) {
            console.log('Aborted.');
            process.exit(0);
        }
    }

    const policies = await prompts([
        {
            type: 'confirm',
            name: 'autoPr',
            message: 'Enable automatic dependency update PRs?',
            initial: true
        },
        {
            type: 'confirm',
            name: 'autoMerge',
            message: 'Enable auto-merge?',
            initial: false
        }
    ]);

    if (policies.autoPr === undefined || policies.autoMerge === undefined) process.exit(1);

    // 6. Jenkins schedule (used by 'ruckus renovate automate')
    const cron = await promptJenkinsSchedule();
    if (!cron) process.exit(1);

    // 7. Save everything locally. Nothing is written to the target repository.
    updateConfig({
        renovateProvider: provider,
        renovateRepoUrl: repoUrl,
        renovate: { autoPr: policies.autoPr, autoMerge: policies.autoMerge, cron }
    });

    logger.success('Renovate settings saved to ruckus.json\n');
    console.log(`   Provider          : ${provider}`);
    console.log(`   Repository        : ${repoUrl}`);
    console.log(`   Dependency PRs    : ${policies.autoPr ? 'Created immediately' : 'Created once checks settle'}`);
    console.log(`   Automerge         : ${policies.autoMerge ? 'Enabled' : 'Disabled'}`);
    console.log(`   Jenkins schedule  : ${describeCron(cron)} (${RENOVATE_TIMEZONE})\n`);

    console.log(`Next steps:
  1. Run 'ruckus renovate check' to run Renovate on demand against the
     repository's development branch.
  2. Run 'ruckus renovate automate' to add a Jenkinsfile that runs Renovate
     on the schedule above.
  Settings stay in ruckus.json; nothing is pushed to the repository by init.\n`);
}

/**
 * Asks how often Jenkins should run Renovate and returns it as a Jenkins cron expression.
 * Returns undefined when the user cancels.
 */
async function promptJenkinsSchedule(): Promise<string | undefined> {
    console.log("Jenkins schedule for 'ruckus renovate automate' ('ruckus renovate check' runs on demand and ignores it).");

    const modeAnswer = await prompts({
        type: 'select',
        name: 'mode',
        message: 'How often should Jenkins run Renovate?',
        choices: [
            { title: `Daily (default: ${describeCron(DEFAULT_CRON)})`, value: 'daily' },
            { title: 'Weekly', value: 'weekly' },
            { title: 'Hourly', value: 'hourly' },
            { title: 'Custom cron expression', value: 'custom' }
        ],
        initial: 0
    });
    const mode = modeAnswer.mode;
    if (!mode) return undefined;

    if (mode === 'daily' || mode === 'weekly') {
        let dayOfWeek: number | undefined;
        if (mode === 'weekly') {
            const dayAnswer = await prompts({
                type: 'select',
                name: 'day',
                message: 'On which day?',
                choices: WEEKDAYS,
                initial: 0
            });
            if (dayAnswer.day === undefined) return undefined;
            dayOfWeek = dayAnswer.day;
        }

        const timeAnswer = await prompts({
            type: 'text',
            name: 'time',
            message: `At what time? (24-hour HH:MM, ${RENOVATE_TIMEZONE})`,
            initial: '23:59',
            validate: (value: string) => parseTime(value) ? true : 'Use 24-hour HH:MM, for example 23:59'
        });
        if (timeAnswer.time === undefined) return undefined;

        const time = parseTime(timeAnswer.time)!;
        return dayOfWeek === undefined
            ? dailyCron(time.hour, time.minute)
            : weeklyCron(dayOfWeek, time.hour, time.minute);
    }

    if (mode === 'hourly') {
        const minuteAnswer = await prompts({
            type: 'number',
            name: 'minute',
            message: 'At which minute of the hour? (0-59)',
            initial: 0,
            min: 0,
            max: 59
        });
        if (minuteAnswer.minute === undefined) return undefined;
        return hourlyCron(minuteAnswer.minute);
    }

    const customAnswer = await prompts({
        type: 'text',
        name: 'cron',
        message: 'Jenkins cron expression (minute hour day-of-month month day-of-week):',
        initial: DEFAULT_CRON,
        validate: (value: string) => cronError(value) ?? true
    });
    if (customAnswer.cron === undefined) return undefined;
    return customAnswer.cron.trim();
}

/**
 * On-demand Renovate run. Targets the same development branch as 'renovate automate',
 * uses the settings saved by 'init', and pushes nothing to the repository (no onboarding).
 */
async function handleCheck(): Promise<void> {
    // Fail before any API call or download: the latest Renovate cannot start on an old Node.js
    const nodeError = nodeVersionError();
    if (nodeError) handleError(nodeError);

    const { provider, host, repoTarget, token, headers } = resolveRepoContext();
    const settings = loadRenovateSettings();

    console.log(`\nResolving development branch...`);
    const targetDev = await resolveDevBranch(provider, host, repoTarget, headers);
    logger.success(`Resolved target branch: ${targetDev.name} (SHA: ${targetDev.sha.substring(0, 7)})`);

    console.log(`\nRunning Renovate on demand for ${repoTarget} on '${targetDev.name}'...`);
    console.log('Onboarding is disabled and no files are pushed; settings come from ruckus.json.\n');

    const envVariables: Record<string, string> = {
        ...process.env as Record<string, string>,
        ...buildRenovateEnv({ provider, host, baseBranch: targetDev.name, settings }),
        RENOVATE_TOKEN: token
    };

    // Show which Renovate version runs: versions that predate the baseBranches -> baseBranchPatterns rename ignore the base branch
    try {
        const version = execSync(`npx --yes ${RENOVATE_PACKAGE} --version`, {
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
            env: envVariables
        }).toString().trim();
        if (version) console.log(`Renovate version: ${version}\n`);
    } catch {
        // Informational only; the run below reports real failures
    }

    try {
        // Execute Renovate via npx, passing the local token as an environment variable
        execSync(`npx --yes ${RENOVATE_PACKAGE} ${repoTarget}`, {
            stdio: 'inherit',
            env: envVariables
        });
        logger.success('Renovate run completed successfully.');
    } catch (error) {
        handleError("Renovate run failed. See the logs above for details.");
    }

    await reportRenovatePullRequests(provider, host, repoTarget, headers, targetDev.name);
}

/**
 * Lists the open Renovate PRs with the branch each one targets, and flags any that do not
 * target the branch this run used (for example PRs left over from earlier runs on the default branch).
 */
async function reportRenovatePullRequests(provider: string, host: string, repoTarget: string, headers: Record<string, string>, expectedBranch: string): Promise<void> {
    try {
        const pullRequests = await listRenovatePullRequests(provider, host, repoTarget, headers);

        console.log(`\nOpen Renovate pull requests in ${repoTarget}:`);
        if (pullRequests.length === 0) {
            console.log('   (none)\n');
            return;
        }

        for (const pr of pullRequests) {
            const matches = pr.baseBranch === expectedBranch;
            console.log(`   ${matches ? '[✓]' : '[!]'} #${pr.number} -> ${pr.baseBranch}  ${pr.title}`);
            if (!matches) console.log(`        ${pr.url}`);
        }
        console.log('');

        const mismatched = pullRequests.filter(pr => pr.baseBranch !== expectedBranch);
        if (mismatched.length === 0) {
            logger.success(`All ${pullRequests.length} open Renovate PR(s) target '${expectedBranch}'.`);
        } else {
            logger.warning(
                `${mismatched.length} open Renovate PR(s) target a different branch than '${expectedBranch}': ` +
                `${mismatched.map(pr => `#${pr.number} -> ${pr.baseBranch}`).join(', ')}. ` +
                `Possible causes: (1) they were created by an earlier run: close them and delete their renovate/* branches, ` +
                `then the next run recreates the updates against '${expectedBranch}'; ` +
                `(2) the Renovate version printed above does not support the base-branch setting; ` +
                `(3) a renovate.json on the repository's default branch sets baseBranches/baseBranchPatterns, which overrides what ruckus passes.`
            );
        }
    } catch (error) {
        logger.warning(`Could not list pull requests to verify their target branch: ${(error as Error).message}`);
    }
}

export async function handleJenkins(): Promise<void> {
    const { provider, host, repoTarget, headers } = resolveRepoContext();
    const settings = loadRenovateSettings();

    try {
        console.log(`\nResolving development branch...`);
        const targetDev = await resolveDevBranch(provider, host, repoTarget, headers);
        logger.success(`Resolved target branch: ${targetDev.name} (SHA: ${targetDev.sha.substring(0, 7)})`);

        console.log(`\nRunning idempotency & conflict checks...`);
        const state = await checkIdempotency(provider, host, repoTarget, targetDev.name, headers);
        const jenkinsfileContent = generateJenkinsfile(provider, repoTarget, host, targetDev.name, settings);

        const identical = state.fileExists && state.fileContent !== undefined && state.fileContent === jenkinsfileContent;

        if (state.fileExists || state.branchExists) {
            if (state.fileExists) {
                logger.warning(`'Jenkinsfile.renovate' already exists on the '${targetDev.name}' branch.`);
                if (identical) {
                    console.log('   It already matches your current settings, so a new PR would contain no changes and the provider will probably refuse it.');
                }
            }
            if (state.branchExists) {
                logger.warning(`Branch '${WORKING_BRANCH}' already exists (any open PR/MR from it will be closed and replaced).`);
            }
            console.log(`   Tip: run 'ruckus renovate init' first if you want to change the schedule or other settings.`);
            const answer = await prompts({
                type: 'confirm',
                name: 'overwrite',
                message: state.fileExists
                    ? `Overwrite the Jenkinsfile through a new pull request into '${targetDev.name}'?`
                    : `Delete branch '${WORKING_BRANCH}' and recreate it with a new pull request?`,
                initial: false
            });
            if (!answer.overwrite) {
                console.log('Aborted. Nothing was changed.');
                return;
            }
            if (state.branchExists) {
                console.log(`\nDeleting existing branch '${WORKING_BRANCH}'...`);
                await deleteBranch(provider, host, repoTarget, WORKING_BRANCH, headers);
                logger.success('Old branch deleted.');
            }
        } else {
            logger.success(`Checks passed. Clean environment confirmed.`);
        }

        console.log(`\nCreating working branch '${WORKING_BRANCH}'...`);
        await createBranch(provider, host, repoTarget, targetDev.name, targetDev.sha, headers);
        logger.success(`Branch created successfully.`);

        console.log(`\nPushing Jenkinsfile.renovate to repository...`);
        await pushFileViaAPI(provider, host, repoTarget, jenkinsfileContent, headers, state.fileSha, state.fileExists);
        logger.success(`File pushed successfully.`);

        console.log(`\nOpening Pull Request...`);
        const prUrl = await createPullRequest(provider, host, repoTarget, targetDev.name, headers);
        logger.success(`Pull Request created successfully!`);

        console.log('');
        console.log('AUTOMATION SETUP COMPLETE');
        console.log(`Jenkins will run Renovate ${describeCron(settings.cron)} (${RENOVATE_TIMEZONE}) against '${targetDev.name}'.`);
        console.log('Renovate settings are embedded in the Jenkinsfile; no renovate.json is needed in the repository.\n');
        console.log('NEXT STEPS (details: README > Jenkins Automation for Renovate)\n');
        console.log('In Jenkins:');
        console.log(`  1. Manage Jenkins -> Tools -> NodeJS installations: add a tool named exactly '${JENKINS_NODEJS_TOOL}' (Node.js 24; needs the NodeJS plugin)`);
        console.log("  2. Manage Jenkins -> Credentials: add a 'Secret text' credential with the ID 'renovate-token-id' (your access token)");
        console.log(`  3. New Item -> Pipeline -> 'Pipeline script from SCM' (Git). Branch: */${WORKING_BRANCH}, Script Path: Jenkinsfile.renovate`);
        console.log("     Private repository? Add a separate 'Username with password' credential (your username + a token that can read the repository) and select it in the job's Credentials dropdown.");
        console.log('  4. Click Build Now once. The cron trigger is only registered after the first build.');
        console.log('\nTo verify the run:');
        console.log("  - Console output shows 'node --version' as v24.x and no ERROR lines");
        console.log(`  - '${targetDev.name}' receives Renovate PRs from 'renovate/*' branches (not main) and a Dependency Dashboard issue\n`);
        console.log('When the test works:');
        console.log(`  5. Merge the setup PR:\n     ${prUrl}`);
        console.log(`  6. In the Jenkins job, change the branch from */${WORKING_BRANCH} to */${targetDev.name}\n`);
        
    } catch (error) {
        // If an explicit throw wasn't caught by handleError
        handleError((error as Error).message);
    }
}

export function handleInfo(): void {
    console.log('\nruckus renovate info - Reading Renovate configuration...\n');
    
    const cwd = process.cwd();

    // Settings saved by 'ruckus renovate init' live in ruckus.json, not in a renovate.json
    let managedSettings: ReturnType<typeof loadConfig> | null = null;
    try {
        managedSettings = loadConfig();
    } catch (error) {
        logger.warning((error as Error).message);
    }
    const ruckusRenovate = managedSettings?.renovate;

    if (managedSettings && ruckusRenovate) {
        console.log('   --- Ruckus Renovate Settings (ruckus.json) ---');
        console.log(`   Provider          : ${managedSettings.renovateProvider ?? 'Not set'}`);
        console.log(`   Repository        : ${managedSettings.renovateRepoUrl ?? 'Not set'}`);
        console.log(`   Dependency PRs    : ${ruckusRenovate.autoPr ? 'Created immediately' : 'Created once checks settle'}`);
        console.log(`   Automerge         : ${ruckusRenovate.autoMerge ? 'Enabled' : 'Disabled'}`);
        console.log(`   Jenkins Schedule  : ${describeCron(ruckusRenovate.cron)} (${RENOVATE_TIMEZONE})`);
        console.log("   Run Modes         : 'check' runs on demand, 'automate' installs the Jenkins job; no renovate.json is pushed\n");
    }
    
    // List of commonly used Renovate configuration locations
    const possibleLocations = [
        'renovate.json',
        'renovate.json5',
        '.github/renovate.json',
        '.renovaterc',
        '.renovaterc.json'
    ];

    let foundConfigPath: string | null = null;
    let relativeConfigPath: string = '';

    // Look for the first available configuration file
    for (const loc of possibleLocations) {
        const fullPath = path.join(cwd, loc);
        if (fs.existsSync(fullPath)) {
            foundConfigPath = fullPath;
            relativeConfigPath = loc;
            break; 
        }
    }

    if (!foundConfigPath) {
        if (ruckusRenovate) {
            console.log('   [i] No renovate.json in this project. That is expected: ruckus passes the settings above to Renovate directly.\n');
            return;
        }
        logger.warning('No Renovate configuration found in this project.');
        console.log("   [i] Recommendation: Run 'ruckus renovate init' to configure Renovate for the target repository.");
        return;
    }

    console.log(`   [✓] Configuration file found at: ${relativeConfigPath}\n`);

    if (foundConfigPath.endsWith('.json5')) {
        logger.warning('JSON5 format requires an external parser (e.g., json5 library). Info extraction is currently skipped for .json5 files.');
        return;
    }

    try {
        const rawContent = fs.readFileSync(foundConfigPath, 'utf-8');
        const cleanContent = stripJsonComments(rawContent);
        const config = JSON.parse(cleanContent);

        // --- Extract Information ---

        // 1. Target Repository (Bot configs use 'repositories', local configs implicitly target the current project)
        let targetRepo = 'Current Project (Local Configuration)';
        if (config.repositories && Array.isArray(config.repositories)) {
            targetRepo = config.repositories.join(', ');
        }

        // 2. Extends (Presets)
        const extendsConfig = config.extends || [];
        const extendsDisplay = extendsConfig.length > 0 ? extendsConfig.join(', ') : 'None';

        // 3. Schedule
        const schedule = config.schedule || ['Run at any time (Default)'];
        const scheduleDisplay = Array.isArray(schedule) ? schedule.join(', ') : schedule;

        // 4. Automerge
        const automerge = config.automerge === true ? 'Enabled' : 'Disabled';

        // 5. Credentials / Host Rules
        let credentialsConfigured = 'No';
        try {
            const activeProviders: string[] = [];
            
            if (getSecureToken('github')) activeProviders.push('GitHub');
            if (getSecureToken('gitea')) activeProviders.push('Gitea');
            if (getSecureToken('gitlab')) activeProviders.push('GitLab');

            if (activeProviders.length > 0) {
                credentialsConfigured = `Yes (Secured in system for: ${activeProviders.join(', ')})`;
            }
        } catch (error) {
            credentialsConfigured = 'Error reading local credentials';
            logger.warning('Could not verify secure token status.');
        }

        // 6. Package Rules (Granular dependency updates)
        const packageRules = config.packageRules || [];
        
        // 7. General Status (enabled property)
        const isEnabled = config.enabled !== false ? 'Yes' : 'No (Globally disabled)';

        // --- Display Information ---
        console.log('   --- Renovate Settings ---');
        console.log(`   Target Repository : ${targetRepo}`);
        console.log(`   Updates Enabled   : ${isEnabled}`);
        console.log(`   Extends Presets   : ${extendsDisplay}`);
        console.log(`   Schedule          : ${scheduleDisplay}`);
        console.log(`   Automerge         : ${automerge}`);
        console.log(`   Credentials Setup : ${credentialsConfigured}`);
        console.log(`   Package Rules     : ${packageRules.length} custom rule(s) applied`);

        console.log('\nInfo extraction complete.\n');

    } catch (error) {
        logger.warning(`Failed to parse ${relativeConfigPath}. Ensure it is valid JSON.`);
        handleError(error as Error);
    }
}