# Ruckus CLI

A simple Command Line Interface (CLI) built with Node.js and TypeScript.

## Prerequisites
- Node.js installed
- Git installed

## Setup & Installation
1. Install package:
   ```bash
   npm install --save-dev git+https://github.com/frontendtritronik/ruckus.git#main
   ```
2. Update package:
   ```bash
   npm update ruckus
   ```
   If npm caches aggressively, you can force a fresh install:
   ```bash
   npm install --save-dev git+https://github.com/frontendtritronik/ruckus.git#main --force
   ```

*Note: The CLI will automatically compile itself upon installation via the `prepare` script.*

## Usage
Because Ruckus is installed locally to your project, you cannot run `ruckus` directly in your terminal. You must use `npx` or add it to your project's npm scripts.

**Method 1: Using npx**
```bash
npx ruckus <command>
```

**Method 2: npm Scripts**
Add a shortcut to your frontend project's `package.json`:
```json
"scripts": {
  "ruckus": "ruckus"
}
```
Now you can run commands like: `npm run ruckus info`


## List of Commands

### General
- `ruckus help`, `--help`, `-h` : Show help menu
- `ruckus --version`, `-v` : Show CLI version
- `ruckus info` : Show system and environment info
- `ruckus config` : Show current project configuration

### Generators
- `ruckus create feature {feature_name}` : Scaffold a new feature directory
- `ruckus create test <component-path>` : Generate Vitest component tests

### Component Inspection
- `ruckus inspect component <component-path>` : Inspect a TSX component and output its analyzed model

### Renovate Tools for Dependency Management
- `ruckus renovate init` : Save the target repository, credential and Renovate settings (PR creation, automerge, Jenkins schedule) to `ruckus.json`. Nothing is pushed to the repository.
- `ruckus renovate check` : Run Renovate on demand against the repository's development branch (`dev`, `develop` or `development`) using the settings from `init`. No onboarding and no files are pushed.
- `ruckus renovate automate` : Open a PR that adds `Jenkinsfile.renovate` (cron trigger + the same Renovate settings) to the development branch
- `ruckus renovate info` : Display Renovate-specific configuration info

`check` runs the latest Renovate on your machine, which needs Node.js 24 or newer (the command stops with a clear message otherwise). The Jenkins job gets Node.js 24 from the `nodejs24` tool (see below).

`check` and `automate` pick the target branch with the same algorithm (`dev`, then `develop`, then `development`, then the first branch starting with `dev`) and fail with a clear message when no such branch exists. Renovate never reads a `renovate.json` from the repository in this setup: the settings travel as environment variables, so nothing is committed to `main`.

### Code Health & Standards
- `ruckus doctor` : Run a health check on the current project setup
- `ruckus check convention` : Validate project architecture and naming conventions based on rules
  - `--json` : Output convention check results in JSON format


## Project Configuration
You can customize the CLI behavior for your specific project by creating a \`ruckus.json\` file in the root directory of your project. If this file is missing, the CLI will safely fall back to its default values. You can also generate the config file by running `ruckus renovate init`.
### Default Values:
```json
{
  "naming": "kebab-case",
  "featuresDirectory": "src/features",
  "includeTests": true
}
```
Supported naming strategies: kebab-case, camelCase, PascalCase, snake_case.

To configure rules' in `ruckus check convention`, add this block in \`ruckus.json\` file:
```json
"rules": {
    "folder-naming-kebab-case": "error",
    "folder-naming-pascal-case": "off",
    "folder-naming-camel-case": "off",
    "folder-naming-snake-case": "off",
    "component-file-kebab-case": "error",
    "component-file-pascal-case": "off",
    "component-file-camel-case": "off",
    "component-file-snake-case": "off",
    "hook-file-kebab-case": "error",
    "hook-file-pascal-case": "off",
    "hook-file-camel-case": "off",
    "hook-file-snake-case": "off",
    "util-api-file-kebab-case": "error",
    "util-api-file-pascal-case": "off",
    "util-api-file-camel-case": "off",
    "util-api-file-snake-case": "off",
    "style-file-kebab-case": "error",
    "style-file-pascal-case": "off",
    "style-file-camel-case": "off",
    "style-file-snake-case": "off",
    "react-component-pascal-case": "error",
    "react-component-kebab-case": "off",
    "react-component-camel-case": "off",
    "react-component-snake-case": "off",
    "variable-function-camel-case": "warning",
    "variable-function-pascal-case": "off",
    "variable-function-kebab-case": "off",
    "variable-function-snake-case": "off",
    "constant-enum-upper-snake-case": "warning"
  }
```
Each rule can be configured to: *error*, *warning*, or *off*

## Feature Generator
Scaffolds a new feature directory with a predefined structure.

**Input Rule**: The <feature-name> argument in the terminal must be written in kebab-case (e.g., user-management). The CLI will automatically convert this name to your preferred casing based on your `ruckus.json` settings.

**Safety Rule**: The generator is non-destructive. If a file or folder already exists, the CLI will abort and will not overwrite your existing code.

### Generator Blueprint
The structure of generated features is completely data-driven. To add new files, folders, or nested directories, edit the `src/core/generator/generator-config.json` file in the CLI source code.

**Key Features**
- `__name__` Placeholder: Use `__name__` in file/folder names. The CLI will dynamically replace it with the generated feature name.
- Nested Structures: Use the "children" array to create folders inside folders.
- File-Specific Naming (Override): You can force a specific file to use a different casing (e.g., React components using PascalCase) by adding the "naming" property, overriding the global project config. **Tentative**

## Jenkins Automation for Renovate

`ruckus renovate automate` opens a pull request that adds `Jenkinsfile.renovate` to your development branch. The file contains everything Jenkins needs: the cron trigger you chose in `init`, the Node.js 24 tool, and the Renovate settings. Nothing is committed to `main`, and no `renovate.json` is needed.

### Overview

| # | Where | What |
|---|-------|------|
| 0 | Terminal | `ruckus renovate init`, then `ruckus renovate automate` (opens the PR) |
| 1 | Jenkins | Install Node.js 24 as a tool named `nodejs24` |
| 2 | Jenkins | Add the Renovate token as a credential with ID `renovate-token-id` |
| 3 | Jenkins | Create a Pipeline job that reads `Jenkinsfile.renovate` |
| 4 | Jenkins | Click Build Now and check the result |
| 5 | Git provider | Merge the setup PR, then point the job at the development branch |

You can test the pipeline right away: steps 1 to 4 work before the setup PR is merged, because the job reads the Jenkinsfile from the `chore/jenkins-renovate` branch.

### Step 0: Generate the Jenkinsfile

```
ruckus renovate init       # repository, token, PR/automerge settings and the schedule
ruckus renovate automate   # opens a PR from chore/jenkins-renovate into your dev branch
```

- To change the schedule or settings later, run `ruckus renovate init`, then `ruckus renovate automate` again. It asks before overwriting the existing Jenkinsfile and branch, and does nothing if the file is already up to date.
- The Jenkinsfile targets the same development branch that `ruckus renovate check` uses.

### Step 1: Install Node.js 24 in Jenkins

Renovate needs Node.js 24 or newer. The Jenkinsfile requests it with `tools { nodejs 'nodejs24' }`.

1. Manage Jenkins > Plugins: install the **NodeJS** plugin.
2. Manage Jenkins > Tools > NodeJS installations > Add NodeJS.
3. Set Name to exactly `nodejs24`, tick Install automatically, and choose a Node.js 24.x version.
4. Save.

To use another tool name, edit the `tools` line in `Jenkinsfile.renovate` (or change `JENKINS_NODEJS_TOOL` in `src/core/automate/index.ts` and run `automate` again).

### Step 2: Add the Renovate token to Jenkins

1. Manage Jenkins > Credentials > System > Global credentials (unrestricted) > Add Credentials.
2. Kind: **Secret text**.
3. Secret: a personal access token for the repository. It must be able to read and write code, create branches and pull/merge requests, and manage issues (the Dependency Dashboard is an issue). Typical scopes: GitHub `repo`; GitLab `api`; Gitea read/write for repository and issue.
4. ID: exactly `renovate-token-id`.
5. Create.

### Step 3: Create the Pipeline job

1. Dashboard > New Item. Enter a name (for example `renovate-pipeline`), choose **Pipeline**, click OK.
2. Under Pipeline, set Definition to **Pipeline script from SCM** and SCM to **Git**.
3. Repository URL: the target repository (for example `https://gitlab.com/group/project`). For a private repository, Jenkins needs a **clone credential**, see "Clone credential for private repositories" below. Without it the URL field shows `Failed to connect to repository ... HTTP Basic: Access denied`.
4. Branches to build: `*/chore/jenkins-renovate` (so you can test before merging the PR).
5. Script Path: exactly `Jenkinsfile.renovate`.
6. Save.

#### Clone credential for private repositories

This is a second credential, separate from `renovate-token-id`: the Secret text credential from Step 2 cannot be selected in the job's Credentials dropdown, which only lists Username with password and SSH credentials.

1. In your Git provider, create an access token that can read the repository (GitLab: `read_repository`; GitHub: `repo`; Gitea: read repository).
2. In the job's Pipeline section, click **+ Add > Jenkins** next to Credentials.
3. Kind: **Username with password**. Username: your provider username (for a GitLab project or group access token, any non-empty value such as `oauth2`). Password: the token.
4. ID: for example `git-clone`. Click Add, then select it in the Credentials dropdown.
5. The red error should disappear. If not, click out of the URL field and back in.

### Step 4: Run it and verify

1. Click **Build Now**. The first build is required: Jenkins only registers the cron trigger after it has read the Jenkinsfile once.
2. Open the build and choose Console Output. A healthy run shows:
   - `node --version` printing `v24.x`
   - the Renovate version number (from `npx renovate --version`, for example `45.x.x`)
   - Renovate cloning the repository and a final `renovate` run summary without `ERROR` lines
3. Check your Git provider:
   - Pull/merge requests from `renovate/*` branches, targeting the **development branch** (not `main`).
   - A "Dependency Dashboard" issue.
4. Check the trigger: the job page (or Configure > Triggers) should now show the schedule. The next build starts by itself at the scheduled time (default: every day at 23:59, Asia/Jakarta). The timezone is set inside the cron spec, so it does not depend on the Jenkins server's timezone.

### Step 5: Merge the setup PR and switch the job to the dev branch

1. Merge the PR opened by `ruckus renovate automate`.
2. In the Jenkins job, Configure > Pipeline > Branches to build: change `*/chore/jenkins-renovate` to your development branch (for example `*/dev`) and save.

The old branch is no longer needed after the merge.

### Troubleshooting

| Symptom | Likely cause and fix |
|---------|----------------------|
| `Tool type "nodejs" does not have an install of "nodejs24" configured` | The NodeJS plugin or tool is missing, or the name differs. See Step 1. |
| `Could not find credentials entry with ID 'renovate-token-id'` | See Step 2. The ID must match exactly and be a Secret text credential. |
| `RegExp.escape is not a function` | Renovate is running on Node.js older than 24. Check that the log prints `node --version` as `v24.x`. |
| `npx` or git cannot reach the network | The Jenkins agent needs outbound access to the npm registry and your Git host. |
| `HTTP Basic: Access denied` on the Repository URL field | Private repository without a clone credential. See "Clone credential for private repositories". |
| 401/403 from the provider | The token is expired or lacks scopes. Update the credential (Step 2). |
| PRs target `main` | A `renovate.json` on `main` can override the target branch. Remove its `baseBranches` / `baseBranchPatterns` entry. |
| No automatic builds | Run Build Now once. Also confirm the job reads the file that contains the `triggers` block. |
| Changed the schedule in `init` | Run `ruckus renovate automate` again, merge the PR, and run the job once so Jenkins picks up the new trigger. |

The target branch is fixed in the Jenkinsfile when `automate` runs. If the development branch is renamed, run `ruckus renovate automate` again (the Jenkinsfile sets both `RENOVATE_BASE_BRANCH_PATTERNS` and `RENOVATE_BASE_BRANCHES`, so older and newer Renovate versions understand it).

## Contributing to Ruckus

If you are developing Ruckus locally:
1. Clone the repository and run `npm install`.
2. Run `npm run build` to compile TypeScript and copy JSON assets.
3. Test locally by running `npm link` in the project folder, and run `ruckus` in a test project. 
*(Remember to unlink and clear `node_modules` before testing the Git installation process again).*