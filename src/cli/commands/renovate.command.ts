import * as fs from 'fs';
import * as path from 'path';
import prompts from 'prompts';
import { execSync } from 'child_process';
import { logger } from '../../core/logger';
import { handleError } from '../../core/errors';
import { DEFAULT_BRANCH_LIMIT, DEFAULT_PR_HOURLY_LIMIT, RenovateSettings, effectiveGitAuthor, isValidLimit, updateConfig, loadConfig } from '../../core/config';
import { isGitHubDotCom, isSupportedProvider } from '../../core/providers/api-base';
import { stripJsonComments } from '../../core/doctor'; 
import { getSecureToken, saveSecureToken, validateToken } from '../../core/credentials';
import { RENOVATE_MIN_NODE, RENOVATE_PACKAGE, RENOVATE_TIMEZONE, RENOVATE_VERSION, buildRenovateEnv, loadRenovateSettings, nodeVersionError } from '../../core/renovate';
import { runAnalyzeCommand } from './renovate-analyze';
import { parsePipelineArgs, runPrepare, runPublish, runValidate } from './renovate-pipeline';
import { DEFAULT_CRON, WEEKDAYS, cronError, cronFrequencyWarning, dailyCron, describeCron, hourlyCron, parseTime, weeklyCron } from '../../core/renovate/cron';
import { GITHUB_COM_TOKEN_CREDENTIAL, JENKINS_NODEJS_TOOL, JENKINS_TOKEN_CREDENTIAL, WORKING_BRANCH,checkIdempotency, createBranch, createPullRequest, deleteBranch, generateJenkinsfile, listRenovatePullRequests, pushFileViaAPI, resolveDevBranch, resolveRepoContext } from '../../core/automate';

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
    } else if (subCommand === 'analyze') {
        await handleAnalyze(args.slice(1));
    } else if (subCommand === 'prepare' || subCommand === 'validate' || subCommand === 'publish') {
        await handlePipeline(subCommand, args.slice(1));
    } else {
        handleError("Unknown renovate command. Try 'ruckus renovate init', 'check', 'automate', 'analyze' or 'info' (Jenkins uses 'prepare', 'validate' and 'publish')");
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
    if (!isSupportedProvider(provider)) {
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

    // 6. Jenkins schedule (used by 'ruckus renovate automate')
    const cron = await promptJenkinsSchedule();
    if (!cron) process.exit(1);

    const frequencyWarning = cronFrequencyWarning(cron);
    if (frequencyWarning) {
        // Advice only: the schedule the user picked is kept
        logger.warning(frequencyWarning);
        console.log("   Keeping your schedule. Run 'ruckus renovate init' again to change it.\n");
    }

    // 7. How many update branches and PRs Renovate may open
    const limits = await promptBranchLimits();
    if (!limits) process.exit(1);

    // 8. Save everything locally. Nothing is written to the target repository.
    //    Replacing the whole 'renovate' block also drops the removed autoPr/autoMerge keys of older files.
    //    A hand-set gitAuthor override (not asked by init) is kept.
    const gitAuthor = loadConfig().renovate?.gitAuthor;
    updateConfig({
        renovateProvider: provider,
        renovateRepoUrl: repoUrl,
        renovate: { cron, branchLimit: limits.branchLimit, prHourlyLimit: limits.prHourlyLimit, ...(gitAuthor ? { gitAuthor } : {}) }
    });

    logger.success('Renovate settings saved to ruckus.json\n');
    console.log(`   Provider          : ${provider}`);
    console.log(`   Repository        : ${repoUrl}`);
    console.log('   Dependency PRs    : Opened automatically by Renovate');
    console.log('   Automerge         : Off (every PR is merged by a person)');
    console.log(`   Open branches     : at most ${limits.branchLimit}`);
    console.log(`   New PRs per run   : at most ${limits.prHourlyLimit} (Renovate counts this per hour)`);
    console.log(`   Jenkins schedule  : ${describeCron(cron)} (${RENOVATE_TIMEZONE})\n`);

    console.log(`Options for next steps:
  1. Run 'ruckus renovate check' to run Renovate on demand against the
     repository's development branch.
  2. Run 'ruckus renovate automate' to add a Jenkinsfile that runs Renovate
     on the schedule above. It prints the Jenkins setup steps.
  Settings stay in ruckus.json; nothing is pushed to the repository by init.

  Jenkins cannot use the token saved on this computer. It needs its own
  credentials (details: README > Jenkins Automation for Renovate):
   - '${JENKINS_TOKEN_CREDENTIAL}' : your ${provider} access token (required)${provider === 'github' ? '' : `
   - '${GITHUB_COM_TOKEN_CREDENTIAL}' : a read-only github.com token (optional, recommended)
     so Renovate can add release notes to PRs`}\n`);
}

/** Asks for Renovate's branch and PR limits. Returns undefined when the user cancels. */
async function promptBranchLimits(): Promise<{ branchLimit: number; prHourlyLimit: number } | undefined> {
    const validate = (value: number) => isValidLimit(value) ? true : 'Enter a whole number of at least 1';

    const answers = await prompts([
        {
            type: 'number',
            name: 'branchLimit',
            message: 'Maximum number of open Renovate update branches:',
            initial: DEFAULT_BRANCH_LIMIT,
            min: 1,
            validate
        },
        {
            type: 'number',
            name: 'prHourlyLimit',
            message: 'Maximum number of new PRs per run (Renovate counts this per hour):',
            initial: DEFAULT_PR_HOURLY_LIMIT,
            min: 1,
            validate
        }
    ]);

    if (!isValidLimit(answers.branchLimit) || !isValidLimit(answers.prHourlyLimit)) return undefined;
    return { branchLimit: answers.branchLimit, prHourlyLimit: answers.prHourlyLimit };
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

        // Upgrading an existing setup: tell the user once what the new Renovate identity does to open PRs
        if (state.fileExists && !identical) {
            await printIdentityMigrationNotice(provider, host, repoTarget, headers, settings);
        }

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
        console.log('Each run, Ruckus checks every renovate/* branch (dependency impact, new HIGH/CRITICAL CVEs, install + test + build)');
        console.log("and posts 3 commit statuses. Renovate opens a PR only when all 3 are green; blocked updates are listed on the Dependency Dashboard.");
        console.log('Renovate settings are embedded in the Jenkinsfile; no renovate.json is needed in the repository.\n');
        console.log('NEXT STEPS (details: README > Jenkins Automation for Renovate)\n');
        console.log('In Jenkins:');
        console.log(`  1. Manage Jenkins -> Tools -> NodeJS installations: add a tool named exactly '${JENKINS_NODEJS_TOOL}' (Node.js 24; needs the NodeJS plugin)`);
        console.log('     The agent also needs git 2.31 or newer. Trivy is downloaded by the job itself when the agent has none.');
        console.log("     The first build's 'Prepare' stage checks these and names anything missing.");
        console.log(`  2. Manage Jenkins -> Credentials: add a 'Secret text' credential with the ID '${JENKINS_TOKEN_CREDENTIAL}' (your ${provider} access token)`);
        console.log('     The token must be able to push branches, set commit statuses, and open/label/comment on PRs (README > Step 2).');
        if (provider === 'github' && isGitHubDotCom(host)) {
            console.log(`     (No '${GITHUB_COM_TOKEN_CREDENTIAL}' is needed: on GitHub this token is also used for release notes.)`);
        } else {
            console.log(`     Optional, recommended: add a second 'Secret text' credential with the ID '${GITHUB_COM_TOKEN_CREDENTIAL}'`);
            console.log('     holding a read-only github.com token (github.com -> Settings -> Developer settings -> Fine-grained tokens,');
            console.log('     "Public repositories (read-only)", no other permissions). Renovate uses it to add release notes to PRs.');
            console.log('     Without it the job still runs; the build log shows a warning.');
        }
        console.log(`  3. New Item -> Pipeline -> 'Pipeline script from SCM' (Git). Branch: */${WORKING_BRANCH}, Script Path: Jenkinsfile.renovate`);
        console.log("     Private repository? Add a separate 'Username with password' credential (your username + a token that can read the repository) and select it in the job's Credentials dropdown.");
        console.log('  4. Click Build Now once. The cron trigger is only registered after the first build.');
        console.log('\nTo verify the run:');
        console.log("  - Optional first: Build with Parameters -> DRY_RUN to check everything without changing the repository");
        console.log(`  - Console output shows 'node --version' as v${RENOVATE_MIN_NODE} or newer, 'Agent is ready.', and no ERROR lines`);
        console.log("  - renovate/* commits show the statuses ruckus/dependency-impact, ruckus/cve-delta and ruckus/application");
        console.log(`  - '${targetDev.name}' receives PRs only for green branches, each with a Ruckus report comment; a Dependency Dashboard issue exists`);
        console.log("  - The build's artifacts contain ruckus-reports/ (one folder per branch)\n");
        console.log('When the test works:');
        console.log(`  5. Merge the setup PR:\n     ${prUrl}`);
        console.log(`  6. In the Jenkins job, change the branch from */${WORKING_BRANCH} to */${targetDev.name}\n`);
        
    } catch (error) {
        // If an explicit throw wasn't caught by handleError
        handleError((error as Error).message);
    }
}

/**
 * Renovate now commits as a bot identity. Branches it created earlier were committed as the token owner,
 * so Renovate treats them as edited by a person: it stops updating them and posts a one-time
 * "Edited/Blocked" comment on their PRs. Nothing breaks, but users should know why.
 */
async function printIdentityMigrationNotice(provider: string, host: string, repoTarget: string, headers: Record<string, string>, settings: RenovateSettings): Promise<void> {
    let openPrs: Awaited<ReturnType<typeof listRenovatePullRequests>> = [];
    try {
        openPrs = await listRenovatePullRequests(provider, host, repoTarget, headers);
    } catch {
        return; // Informational only
    }
    if (openPrs.length === 0) return;

    console.log('');
    logger.warning(`Upgrading an existing Renovate setup: ${openPrs.length} Renovate PR(s) are open in ${repoTarget}.`);
    console.log(`   From the next Jenkins run, Renovate commits as '${effectiveGitAuthor(settings)}' so that developers'`);
    console.log('   fix commits on renovate/* branches are kept. Branches created before this change were committed');
    console.log('   under your token, so Renovate treats them as edited by a person:');
    console.log('     - it stops updating them and posts a one-time "Edited/Blocked" comment on each PR;');
    console.log('     - the PRs stay open and can still be reviewed and merged.');
    console.log("   To hand a PR back to Renovate, tick its 'rebase/retry' checkbox: Renovate rebuilds the branch on the next run.");
    console.log('   Do not close such a PR to reset it: Renovate treats a closed PR as "skip this version".\n');
}

async function handlePipeline(command: 'prepare' | 'validate' | 'publish', args: string[]): Promise<void> {
    try {
        const parsed = parsePipelineArgs(args);
        process.exitCode = command === 'prepare' ? await runPrepare(parsed)
            : command === 'validate' ? await runValidate(parsed)
                : await runPublish(parsed);
    } catch (error) {
        handleError((error as Error).message);
    }
}

async function handleAnalyze(args: string[]): Promise<void> {
    try {
        process.exitCode = await runAnalyzeCommand(args);
    } catch (error) {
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
        console.log('   Dependency PRs    : Opened by Renovate once the 3 Ruckus checks are green (Jenkins)');
        console.log('   Automerge         : Off (every PR is merged by a person)');
        console.log(`   Open branches     : at most ${ruckusRenovate.branchLimit}`);
        console.log(`   New PRs per run   : at most ${ruckusRenovate.prHourlyLimit} (per hour)`);
        console.log(`   Jenkins Schedule  : ${describeCron(ruckusRenovate.cron)} (${RENOVATE_TIMEZONE})`);
        console.log(`   Renovate version  : ${RENOVATE_VERSION} (needs Node.js ${RENOVATE_MIN_NODE}+)`);
        console.log(`   Commits as        : ${effectiveGitAuthor(ruckusRenovate)}`);
        const credentials = managedSettings.renovateProvider === 'github' && /^https?:\/\/(www\.)?github\.com\//i.test(managedSettings.renovateRepoUrl ?? '')
            ? `'${JENKINS_TOKEN_CREDENTIAL}'`
            : `'${JENKINS_TOKEN_CREDENTIAL}' (required), '${GITHUB_COM_TOKEN_CREDENTIAL}' (optional)`;
        console.log(`   Jenkins creds     : ${credentials}`);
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