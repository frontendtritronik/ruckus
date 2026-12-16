import { handleError } from '../../core/errors';
import { RenovateSettings, loadConfig } from '../config';
import { getSecureToken } from '../credentials';
import { logger } from '../logger';
import { RENOVATE_PACKAGE, RENOVATE_TIMEZONE, buildRenovateEnv } from '../renovate';
import { apiBaseUrl, isGitHubDotCom } from '../providers/api-base';

export const WORKING_BRANCH = 'chore/jenkins-renovate';
// Name of the NodeJS tool (Node.js 24) that must exist in Jenkins: Manage Jenkins > Tools > NodeJS installations
export const JENKINS_NODEJS_TOOL = 'nodejs24';
// Jenkins 'Secret text' credential IDs the generated Jenkinsfile expects
export const JENKINS_TOKEN_CREDENTIAL = 'renovate-token-id';
// Optional read-only github.com token. Renovate uses it to fetch release notes/changelogs for PRs when the
// repository is not on github.com (on github.com the provider token already covers this).
export const GITHUB_COM_TOKEN_CREDENTIAL = 'github-com-token-id';
const FILE_NAME = 'Jenkinsfile.renovate';
/**
 * The Ruckus version Jenkins installs: its own copy, never the application's devDependency.
 * TODO(release): pin a release tag instead of the main branch once Ruckus has versioned releases.
 */
export const RUCKUS_GIT_REF = 'main';
export const RUCKUS_PACKAGE_SPEC = `git+https://github.com/frontendtritronik/ruckus.git#${RUCKUS_GIT_REF}`;
/** Where the Prepare stage installs it, relative to the Jenkins workspace */
export const RUCKUS_BIN = '.ruckus/cli/node_modules/.bin/ruckus';

// Helper to generate the headers based on the provider
export function getAuthHeaders(provider: string, token: string): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
    };
    if (provider === 'github') {
        headers['Authorization'] = `Bearer ${token}`;
        headers['Accept'] = 'application/vnd.github.v3+json';
    } else if (provider === 'gitea') {
        headers['Authorization'] = `token ${token}`;
    } else if (provider === 'gitlab') {
        headers['PRIVATE-TOKEN'] = token;
    }
    return headers;
}

export interface RepoContext {
    provider: string;
    host: string;
    repoTarget: string;
    token: string;
    headers: Record<string, string>;
}

/**
 * Reads the provider, repository URL and credential saved by 'ruckus renovate init'.
 * Shared by 'renovate check' and 'renovate automate' so both resolve the same repository.
 */
export function resolveRepoContext(): RepoContext {
    const config = loadConfig();
    const provider = config.renovateProvider?.toLowerCase();
    const repoUrl = config.renovateRepoUrl?.trim().replace(/\/+$/, '');

    if (!provider || !repoUrl) handleError("Renovate is not initialized. Run 'ruckus renovate init' first.");

    const token = getSecureToken(provider);
    if (!token) handleError(`Local credential for ${provider} is missing. Please re-run init or configure it.`);

    const match = repoUrl.match(/https?:\/\/([^/]+)\/([^/]+\/[^/]+?)(?:\.git)?$/);
    if (!match || !match[1] || !match[2]) {
        handleError("Invalid repository URL stored in config. Could not extract host and repo target.");
    }

    return {
        provider,
        host: match[1],
        repoTarget: match[2],
        token,
        headers: getAuthHeaders(provider, token)
    };
}

// ==========================================
// PHASE 1: Target Branch Resolution
// ==========================================
const MAX_BRANCH_PAGES = 50;

function describeFetchError(error: unknown): string {
    const err = error as any;
    const cause = err?.cause?.code || err?.cause?.message;
    return cause ? `${err?.message} (${cause})` : String(err?.message ?? error);
}

async function fetchAllBranches(provider: string, host: string, repoTarget: string, headers: Record<string, string>): Promise<any[]> {
    const encodedRepo = encodeURIComponent(repoTarget);
    let baseUrl = '';
    let pageQuery = (page: number) => `per_page=100&page=${page}`;

    if (provider === 'github') {
        baseUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/branches`;
    } else if (provider === 'gitea') {
        baseUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/branches`;
        pageQuery = (page) => `limit=50&page=${page}`;
    } else if (provider === 'gitlab') {
        baseUrl = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/repository/branches`;
    } else {
        handleError(`Unsupported provider '${provider}'.`);
    }

    // The branch API is paginated; reading only the first page could miss 'dev'/'develop' in repos with many branches
    const branches: any[] = [];
    let previousFirstName: string | undefined;

    for (let page = 1; page <= MAX_BRANCH_PAGES; page++) {
        let response: Response;
        try {
            response = await fetch(`${baseUrl}?${pageQuery(page)}`, { headers });
        } catch (error) {
            handleError(`Could not reach ${host} to list the branches of ${repoTarget}: ${describeFetchError(error)}`);
        }

        if (response.status === 401 || response.status === 403) {
            handleError(`Token was rejected, lacks permission, or hit an API rate limit while listing the branches of ${repoTarget} on ${host} (HTTP ${response.status}). Check the stored ${provider} credential.`);
        }
        if (response.status === 404) {
            handleError(`Repository ${repoTarget} was not found on ${host}, or the token cannot see it.`);
        }
        if (!response.ok) {
            handleError(`Failed to fetch the branches of ${repoTarget}. Status: ${response.status}`);
        }

        const batch: any[] = await response.json();
        if (!Array.isArray(batch) || batch.length === 0) break;

        // Guard against an API that ignores the page parameter and keeps returning the same page
        const firstName: string | undefined = batch[0]?.name;
        if (page > 1 && firstName === previousFirstName) break;
        previousFirstName = firstName;

        branches.push(...batch);
    }

    return branches;
}

export async function resolveDevBranch(provider: string, host: string, repoTarget: string, headers: Record<string, string>) {
    const branches = await fetchAllBranches(provider, host, repoTarget, headers);

    const devRegex = /^dev/i;
    const devBranches = branches.filter(b => devRegex.test(b.name));

    if (devBranches.length === 0) {
        const names = branches.map(b => b.name);
        const shown = names.slice(0, 10).join(', ') + (names.length > 10 ? `, ... (+${names.length - 10} more)` : '');
        logger.warning(`Branches found in ${repoTarget}: ${shown || '(none)'}`);
        handleError(`No development branch found in ${repoTarget}. Expected a branch named dev, develop or development (or any branch starting with 'dev'). Create one and run the command again.`);
    }

    // Priority: dev -> develop -> development -> anything else starting with 'dev'
    const selectedBranch = devBranches.find(b => b.name.toLowerCase() === 'dev') 
                        || devBranches.find(b => b.name.toLowerCase() === 'develop') 
                        || devBranches.find(b => b.name.toLowerCase() === 'development') 
                        || devBranches[0];

    if (!['dev', 'develop', 'development'].includes(selectedBranch.name.toLowerCase())) {
        logger.warning(`No dev, develop or development branch found. Falling back to '${selectedBranch.name}' (the first branch starting with 'dev').`);
    }

    // GitHub uses commit.sha, Gitea/GitLab use commit.id
    const sha: string | undefined = selectedBranch.commit?.sha || selectedBranch.commit?.id;
    if (!sha) handleError(`Could not read the latest commit of branch '${selectedBranch.name}' in ${repoTarget}.`);

    return { name: selectedBranch.name, sha };
}

export interface RenovatePullRequest {
    number: number;
    title: string;
    url: string;
    headBranch: string;
    baseBranch: string;
}

const MAX_PR_PAGES = 10;

/**
 * Lists the open pull/merge requests opened from Renovate branches ('renovate/*'),
 * including the branch each one targets. Used by 'renovate check' to verify the target branch.
 */
export async function listRenovatePullRequests(provider: string, host: string, repoTarget: string, headers: Record<string, string>): Promise<RenovatePullRequest[]> {
    const encodedRepo = encodeURIComponent(repoTarget);
    let baseUrl = '';
    let pageQuery = (page: number) => `state=open&per_page=100&page=${page}`;

    if (provider === 'github') {
        baseUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/pulls`;
    } else if (provider === 'gitea') {
        baseUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/pulls`;
        pageQuery = (page) => `state=open&limit=50&page=${page}`;
    } else if (provider === 'gitlab') {
        baseUrl = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/merge_requests`;
        pageQuery = (page) => `state=opened&per_page=100&page=${page}`;
    } else {
        return [];
    }

    const pullRequests: RenovatePullRequest[] = [];
    let previousFirstNumber: number | undefined;

    for (let page = 1; page <= MAX_PR_PAGES; page++) {
        const response = await fetch(`${baseUrl}?${pageQuery(page)}`, { headers });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const batch: any[] = await response.json();
        if (!Array.isArray(batch) || batch.length === 0) break;

        // GitHub/Gitea use number, head.ref, base.ref, html_url; GitLab uses iid, source_branch, target_branch, web_url
        const firstNumber: number | undefined = batch[0]?.number ?? batch[0]?.iid;
        if (page > 1 && firstNumber === previousFirstNumber) break;
        previousFirstNumber = firstNumber;

        for (const pr of batch) {
            const headBranch: string = pr.head?.ref ?? pr.source_branch ?? '';
            if (!headBranch.startsWith('renovate/')) continue;
            pullRequests.push({
                number: pr.number ?? pr.iid,
                title: pr.title ?? '',
                url: pr.html_url ?? pr.web_url ?? '',
                headBranch,
                baseBranch: pr.base?.ref ?? pr.target_branch ?? ''
            });
        }
    }

    return pullRequests;
}

// ==========================================
// PHASE 2: Idempotency & Conflict Checks
// ==========================================
export interface IdempotencyState {
    /** The working branch (chore/jenkins-renovate) already exists */
    branchExists: boolean;
    /** Jenkinsfile.renovate already exists on the dev branch */
    fileExists: boolean;
    /** Blob sha of the existing file (GitHub/Gitea need it to update the file) */
    fileSha?: string;
    /** Decoded content of the existing file */
    fileContent?: string;
}

/** Reports what already exists; the caller decides whether to ask the user to overwrite. */
export async function checkIdempotency(provider: string, host: string, repoTarget: string, devBranch: string, headers: Record<string, string>): Promise<IdempotencyState> {
    const encodedRepo = encodeURIComponent(repoTarget);
    const encodedFile = encodeURIComponent(FILE_NAME);
    
    let branchCheckUrl = '';
    let fileCheckUrl = '';

    if (provider === 'github') {
        branchCheckUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/branches/${WORKING_BRANCH}`;
        fileCheckUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/contents/${FILE_NAME}?ref=${devBranch}`;
    } else if (provider === 'gitea') {
        branchCheckUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/branches/${WORKING_BRANCH}`;
        fileCheckUrl = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/contents/${FILE_NAME}?ref=${devBranch}`;
    } else if (provider === 'gitlab') {
        const encodedWorkingBranch = encodeURIComponent(WORKING_BRANCH);
        branchCheckUrl = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/repository/branches/${encodedWorkingBranch}`;
        fileCheckUrl = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/repository/files/${encodedFile}?ref=${devBranch}`;
    }

    const state: IdempotencyState = { branchExists: false, fileExists: false };

    // 1. Check if PR branch already exists
    const branchRes = await fetch(branchCheckUrl, { headers });
    state.branchExists = branchRes.ok;

    // 2. Check if Jenkinsfile already exists on the dev branch
    const fileRes = await fetch(fileCheckUrl, { headers });
    if (fileRes.ok) {
        state.fileExists = true;
        try {
            const data: any = await fileRes.json();
            state.fileSha = data.blob_id ?? data.sha;
            if (typeof data.content === 'string') {
                state.fileContent = Buffer.from(data.content.replace(/\s/g, ''), 'base64').toString('utf-8');
            }
        } catch {
            // Details are optional: the overwrite still works without them on GitLab
        }
    }

    return state;
}

// ==========================================
// Branch removal (used when the user agrees to overwrite)
// ==========================================
export async function deleteBranch(provider: string, host: string, repoTarget: string, branch: string, headers: Record<string, string>) {
    const encodedRepo = encodeURIComponent(repoTarget);
    let url = '';

    if (provider === 'github') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/git/refs/heads/${branch}`;
    } else if (provider === 'gitea') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/branches/${branch}`;
    } else if (provider === 'gitlab') {
        url = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/repository/branches/${encodeURIComponent(branch)}`;
    }

    const response = await fetch(url, { method: 'DELETE', headers });
    if (!response.ok && response.status !== 404) {
        const err = await response.text();
        handleError(`Failed to delete branch '${branch}'. Status: ${response.status}\nDetails: ${err}\nIt may be protected; delete it manually and run the command again.`);
    }
}

// ==========================================
// PHASE 3: Branch Creation
// ==========================================
export async function createBranch(provider: string, host: string, repoTarget: string, devBranch: string, devSha: string, headers: Record<string, string>) {
    const encodedRepo = encodeURIComponent(repoTarget);
    let url = '';
    let body: any = {};

    if (provider === 'github') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/git/refs`;
        body = { ref: `refs/heads/${WORKING_BRANCH}`, sha: devSha };
    } else if (provider === 'gitea') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/branches`;
        body = { new_branch_name: WORKING_BRANCH, old_ref_name: devBranch };
    } else if (provider === 'gitlab') {
        url = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/repository/branches`;
        body = { branch: WORKING_BRANCH, ref: devBranch };
    }

    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!response.ok) {
        const err = await response.text();
        handleError(`Failed to create branch '${WORKING_BRANCH}'. Status: ${response.status}\nDetails: ${err}`);
    }
}

// ==========================================
// PHASE 4: Payload Generation & File Push
// ==========================================
// Escapes a value for use inside a single-quoted Groovy string (no interpolation happens in those)
function groovyEscape(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * The gated pipeline (Ruckus Renovate v2). Every step is a plain 'sh' step, like v1, so it runs on the
 * same agents. Order per run:
 *   Prepare         install Ruckus, check Node.js / git / npm, download Trivy if missing, probe the optional github.com token
 *   Renovate (1)    create and update renovate/* branches; no PRs yet (prCreation 'status-success')
 *   Check (4 stages) ruckus renovate validate --step impact | cve | application | decide -> 3 commit statuses
 *   Renovate (2)    Renovate opens PRs for branches whose statuses are all green (up to prHourlyLimit)
 *   Publish         ruckus renovate publish: PRs for developer-fixed branches, labels, report comments
 */
export function generateJenkinsfile(provider: string, repoTarget: string, host: string, devBranchName: string, settings: RenovateSettings): string {
    if (!/^[\w.-]+(\/[\w.-]+)+$/.test(repoTarget)) throw new Error(`Unexpected repository path '${repoTarget}'.`);

    const env: Record<string, string> = {
        ...buildRenovateEnv({ provider, host, baseBranch: devBranchName, settings, prCreation: 'status-success' }),
        RUCKUS_PACKAGE: RUCKUS_PACKAGE_SPEC,
        RUCKUS: RUCKUS_BIN,
        RUCKUS_REPO_URL: `https://${host}/${repoTarget}`,
        RUCKUS_BASE_BRANCH: devBranchName
    };
    const envLines = Object.entries(env)
        .map(([key, value]) => `        ${key} = '${groovyEscape(value)}'`)
        .join('\n');

    // Jenkins evaluates the cron in the controller's timezone unless the spec starts with a TZ= line
    const cronSpec = `TZ=${RENOVATE_TIMEZONE}\\n${groovyEscape(settings.cron)}`;
    // github.com repositories: the Renovate token also reads release notes, no extra credential
    const optionalToken = !(provider === 'github' && isGitHubDotCom(host));
    const renovate = `sh \'\'\'
                    if [ "$DRY_RUN" = "true" ]; then export RENOVATE_DRY_RUN=full; fi
                    export PATH="$PWD/.ruckus/bin:$PATH"
                    npx --yes ${RENOVATE_PACKAGE} ${repoTarget}
                \'\'\'`;
    const wrap = (step: string) => optionalToken ? `withGithubComToken {\n                    ${step}\n                }` : step;
    const dryRunFlag = '$([ "$DRY_RUN" = "true" ] && echo --dry-run)';

    return `// Generated by 'ruckus renovate automate' (gated pipeline). Do not edit by hand: run 'automate' again.
// Renovate runs without onboarding; all settings are in the environment block, nothing is read from the repository.
// When the agent has no suitable pnpm or Yarn 1, 'prepare' installs one and Renovate finds it in .ruckus/bin.
// Renovate opens a PR only after Ruckus has posted three green statuses on the branch:
// ruckus/dependency-impact, ruckus/cve-delta and ruckus/application. Reports are archived as build artifacts.
${optionalToken ? `
// Runs the steps with the optional read-only github.com token (release notes), if that credential exists
def withGithubComToken(Closure body) {
    if (env.HAS_GITHUB_COM_TOKEN == 'true') {
        withCredentials([string(credentialsId: '${GITHUB_COM_TOKEN_CREDENTIAL}', variable: 'RENOVATE_GITHUB_COM_TOKEN')]) { body() }
    } else {
        body()
    }
}
` : ''}
pipeline {
    agent any
    tools { nodejs '${groovyEscape(JENKINS_NODEJS_TOOL)}' }
    triggers { cron('${cronSpec}') }
    options {
        disableConcurrentBuilds()
        timeout(time: 4, unit: 'HOURS')
    }
    parameters {
        booleanParam(name: 'DRY_RUN', defaultValue: false, description: 'Check everything, but change nothing: no branches, statuses, PRs or comments.')
        string(name: 'RECHECK_BRANCH', defaultValue: '', description: 'Optional: check only this renovate/* branch now (for example after pushing a fix). Use the full name, e.g. renovate/axios-1.x. Renovate does not update branches before the check; its later pass can still create or rebase other branches, which the next run checks.')
    }
    environment {
        RENOVATE_TOKEN = credentials('${JENKINS_TOKEN_CREDENTIAL}')
${envLines}
    }
    stages {
        stage('Prepare') {
            steps {
                sh 'node --version'
                sh 'npx --yes ${RENOVATE_PACKAGE} --version'
                sh 'npm install --no-save --no-package-lock --no-audit --no-fund --prefix .ruckus/cli "$RUCKUS_PACKAGE"'
                sh '"$RUCKUS" renovate prepare'${optionalToken ? `
                script {
                    env.HAS_GITHUB_COM_TOKEN = 'true'
                    try {
                        withCredentials([string(credentialsId: '${GITHUB_COM_TOKEN_CREDENTIAL}', variable: 'RENOVATE_GITHUB_COM_TOKEN')]) {}
                    } catch (err) {
                        env.HAS_GITHUB_COM_TOKEN = 'false'
                        echo "WARNING: Jenkins credential '${GITHUB_COM_TOKEN_CREDENTIAL}' not found. Running without a github.com token: PRs and reports may miss release notes."
                    }
                }` : ''}
            }
        }
        stage('Renovate: update branches') {
            when { expression { !params.RECHECK_BRANCH?.trim() } }
            steps {
                ${wrap(renovate)}
            }
        }
        stage('Ruckus: dependency impact') {
            steps {
                ${wrap(`sh '"$RUCKUS" renovate validate --step impact ${dryRunFlag} \${RECHECK_BRANCH:+--branch "$RECHECK_BRANCH"}'`)}
            }
        }
        stage('Ruckus: vulnerabilities') {
            steps {
                sh '"$RUCKUS" renovate validate --step cve ${dryRunFlag}'
            }
        }
        stage('Ruckus: install, test, build') {
            steps {
                sh '"$RUCKUS" renovate validate --step application ${dryRunFlag}'
            }
        }
        stage('Ruckus: decide and post statuses') {
            steps {
                sh '"$RUCKUS" renovate validate --step decide ${dryRunFlag}'
            }
        }
        stage('Renovate: open PRs') {
            steps {
                ${wrap(renovate)}
            }
        }
        stage('Ruckus: publish') {
            steps {
                sh '"$RUCKUS" renovate publish ${dryRunFlag}'
            }
        }
    }
    post {
        always {
            archiveArtifacts artifacts: 'ruckus-reports/**', allowEmptyArchive: true
        }
    }
}
`;
}

/**
 * Runs Renovate with the optional github.com token when the Jenkins credential exists, and without it
 * (plus a warning in the build log) when it does not. A missing credential must not fail the build.
 */

export async function pushFileViaAPI(provider: string, host: string, repoTarget: string, content: string, headers: Record<string, string>, existingFileSha?: string, fileExists = false) {
    const encodedRepo = encodeURIComponent(repoTarget);
    const encodedFile = encodeURIComponent(FILE_NAME);
    const base64Content = Buffer.from(content).toString('base64');
    
    let url = '';
    // Creating a file is PUT on GitHub and POST elsewhere; updating an existing file is PUT everywhere
    let method = provider === 'github' || fileExists ? 'PUT' : 'POST';
    let body: any = {
        content: base64Content,
        message: fileExists ? 'chore: update Jenkinsfile for Renovate automation' : 'chore: add Jenkinsfile for Renovate automation'
    };
    if (fileExists && provider !== 'gitlab') {
        if (!existingFileSha) handleError(`Could not read the current sha of '${FILE_NAME}', so it cannot be updated.`);
        body.sha = existingFileSha;
    }

    if (provider === 'github') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/contents/${FILE_NAME}`;
        body.branch = WORKING_BRANCH;
    } else if (provider === 'gitea') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/contents/${FILE_NAME}`;
        body.branch = WORKING_BRANCH;
    } else if (provider === 'gitlab') {
        url = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/repository/files/${encodedFile}`;
        body.branch = WORKING_BRANCH;
        body.encoding = 'base64';
        body.commit_message = body.message;
    }

    const response = await fetch(url, { method, headers, body: JSON.stringify(body) });
    if (!response.ok) {
        const err = await response.text();
        handleError(`Failed to push file via API. Status: ${response.status}\nDetails: ${err}`);
    }
}

// ==========================================
// PHASE 5: Pull Request Automation
// ==========================================
export async function createPullRequest(provider: string, host: string, repoTarget: string, devBranch: string, headers: Record<string, string>): Promise<string> {
    const encodedRepo = encodeURIComponent(repoTarget);
    let url = '';
    let body: any = {
        title: 'chore: setup Renovate automation pipeline',
        description: 'Automated PR by ruckus to configure Jenkins and Renovate.'
    };

    if (provider === 'github') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/pulls`;
        body.head = WORKING_BRANCH;
        body.base = devBranch;
        body.body = body.description;
    } else if (provider === 'gitea') {
        url = `${apiBaseUrl(provider, host)}/repos/${repoTarget}/pulls`;
        body.head = WORKING_BRANCH;
        body.base = devBranch;
        body.body = body.description;
    } else if (provider === 'gitlab') {
        url = `${apiBaseUrl(provider, host)}/projects/${encodedRepo}/merge_requests`;
        body.source_branch = WORKING_BRANCH;
        body.target_branch = devBranch;
    }

    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!response.ok) {
        const err = await response.text();
        handleError(`Failed to create Pull Request. Status: ${response.status}\nDetails: ${err}`);
    }

    const data = await response.json();
    // GitHub/Gitea use html_url, GitLab uses web_url
    return data.html_url || data.web_url; 
}
