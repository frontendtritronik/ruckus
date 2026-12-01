import { handleError } from '../../core/errors';
import { RenovateSettings, loadConfig } from '../config';
import { getSecureToken } from '../credentials';
import { logger } from '../logger';
import { RENOVATE_PACKAGE, RENOVATE_TIMEZONE, buildRenovateEnv } from '../renovate';

export const WORKING_BRANCH = 'chore/jenkins-renovate';
// Name of the NodeJS tool (Node.js 24) that must exist in Jenkins: Manage Jenkins > Tools > NodeJS installations
export const JENKINS_NODEJS_TOOL = 'nodejs24';
const FILE_NAME = 'Jenkinsfile.renovate';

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
        baseUrl = `https://api.github.com/repos/${repoTarget}/branches`;
    } else if (provider === 'gitea') {
        baseUrl = `https://${host}/api/v1/repos/${repoTarget}/branches`;
        pageQuery = (page) => `limit=50&page=${page}`;
    } else if (provider === 'gitlab') {
        baseUrl = `https://${host}/api/v4/projects/${encodedRepo}/repository/branches`;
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
        baseUrl = `https://api.github.com/repos/${repoTarget}/pulls`;
    } else if (provider === 'gitea') {
        baseUrl = `https://${host}/api/v1/repos/${repoTarget}/pulls`;
        pageQuery = (page) => `state=open&limit=50&page=${page}`;
    } else if (provider === 'gitlab') {
        baseUrl = `https://${host}/api/v4/projects/${encodedRepo}/merge_requests`;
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
        branchCheckUrl = `https://api.github.com/repos/${repoTarget}/branches/${WORKING_BRANCH}`;
        fileCheckUrl = `https://api.github.com/repos/${repoTarget}/contents/${FILE_NAME}?ref=${devBranch}`;
    } else if (provider === 'gitea') {
        branchCheckUrl = `https://${host}/api/v1/repos/${repoTarget}/branches/${WORKING_BRANCH}`;
        fileCheckUrl = `https://${host}/api/v1/repos/${repoTarget}/contents/${FILE_NAME}?ref=${devBranch}`;
    } else if (provider === 'gitlab') {
        const encodedWorkingBranch = encodeURIComponent(WORKING_BRANCH);
        branchCheckUrl = `https://${host}/api/v4/projects/${encodedRepo}/repository/branches/${encodedWorkingBranch}`;
        fileCheckUrl = `https://${host}/api/v4/projects/${encodedRepo}/repository/files/${encodedFile}?ref=${devBranch}`;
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
        url = `https://api.github.com/repos/${repoTarget}/git/refs/heads/${branch}`;
    } else if (provider === 'gitea') {
        url = `https://${host}/api/v1/repos/${repoTarget}/branches/${branch}`;
    } else if (provider === 'gitlab') {
        url = `https://${host}/api/v4/projects/${encodedRepo}/repository/branches/${encodeURIComponent(branch)}`;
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
        url = `https://api.github.com/repos/${repoTarget}/git/refs`;
        body = { ref: `refs/heads/${WORKING_BRANCH}`, sha: devSha };
    } else if (provider === 'gitea') {
        url = `https://${host}/api/v1/repos/${repoTarget}/branches`;
        body = { new_branch_name: WORKING_BRANCH, old_ref_name: devBranch };
    } else if (provider === 'gitlab') {
        url = `https://${host}/api/v4/projects/${encodedRepo}/repository/branches`;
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

export function generateJenkinsfile(provider: string, repoTarget: string, host: string, devBranchName: string, settings: RenovateSettings): string {
    // Same environment 'ruckus renovate check' uses, so both target the same branch with the same settings
    const env = buildRenovateEnv({ provider, host, baseBranch: devBranchName, settings });
    const envLines = Object.entries(env)
        .map(([key, value]) => `        ${key} = '${groovyEscape(value)}'`)
        .join('\n');

    // Jenkins evaluates the cron in the controller's timezone unless the spec starts with a TZ= line
    const cronSpec = `TZ=${RENOVATE_TIMEZONE}\\n${groovyEscape(settings.cron)}`;

    return `// Generated by 'ruckus renovate automate'. Renovate runs without onboarding;
// all of its settings are in the environment block below, nothing is read from the repository.
pipeline {
    agent any
    tools { nodejs '${groovyEscape(JENKINS_NODEJS_TOOL)}' }
    triggers { cron('${cronSpec}') }
    environment {
        RENOVATE_TOKEN = credentials('renovate-token-id')
${envLines}
    }
    stages {
        stage('Run Renovate') {
            steps {
                sh 'node --version'
                sh 'npx --yes ${RENOVATE_PACKAGE} --version'
                sh 'npx --yes ${RENOVATE_PACKAGE} ${repoTarget}'
            }
        }
    }
}`;
}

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
        url = `https://api.github.com/repos/${repoTarget}/contents/${FILE_NAME}`;
        body.branch = WORKING_BRANCH;
    } else if (provider === 'gitea') {
        url = `https://${host}/api/v1/repos/${repoTarget}/contents/${FILE_NAME}`;
        body.branch = WORKING_BRANCH;
    } else if (provider === 'gitlab') {
        url = `https://${host}/api/v4/projects/${encodedRepo}/repository/files/${encodedFile}`;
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
        url = `https://api.github.com/repos/${repoTarget}/pulls`;
        body.head = WORKING_BRANCH;
        body.base = devBranch;
        body.body = body.description;
    } else if (provider === 'gitea') {
        url = `https://${host}/api/v1/repos/${repoTarget}/pulls`;
        body.head = WORKING_BRANCH;
        body.base = devBranch;
        body.body = body.description;
    } else if (provider === 'gitlab') {
        url = `https://${host}/api/v4/projects/${encodedRepo}/merge_requests`;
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
