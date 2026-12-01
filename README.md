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
To set up continuous dependency updates using the `renovate automate` command, follow these steps to configure your Jenkins environment:

**Step 0: Install Node.js 24 in Jenkins**
The generated Jenkinsfile runs Renovate with `tools { nodejs 'nodejs24' }`, so Jenkins needs the NodeJS plugin and a matching tool:
1. Install the NodeJS plugin (Manage Jenkins > Plugins).
2. Go to Manage Jenkins > Tools > NodeJS installations > Add NodeJS.
3. Set Name to exactly `nodejs24` and choose a Node.js 24.x version (Install automatically).
4. Click Save. The build log prints `node --version` so you can confirm it.

To use a different tool name, change `JENKINS_NODEJS_TOOL` in `src/core/automate/index.ts`, or edit the `tools` line in `Jenkinsfile.renovate`.

**Step 1: Set Up the Credential**
1. Open your Jenkins Dashboard and go to Manage Jenkins > Credentials.
2. Click System > Global credentials (unrestricted) > Add Credentials.
3. Set Kind to Secret text.
4. In the Secret field, paste your Personal Access Token (from GitHub, Gitea, or GitLab).
5. In the ID field, type exactly: renovate-token-id.
6. Click Create.

**Step 2: Create the Pipeline Job**
1. Go back to the Jenkins Dashboard and click New Item.
2. Enter a name (e.g., renovate-pipeline-test), select Pipeline, and click OK.
3. Scroll down to the Pipeline section at the bottom of the configuration page.
4. Change the Definition dropdown to Pipeline script from SCM.
5. Change the SCM dropdown to Git.
6. Enter your Repository URL. If your repository is private, select your Git credentials in the Credentials dropdown (this is for cloning the repo, separate from the Renovate token).
7. Under Branches to build, change */master to */chore/jenkins-renovate (this allows you to test the pipeline before merging the Pull Request).
8. Change the Script Path to exactly Jenkinsfile.renovate.
9. Click Save.

**Step 3: Run and Verify the Cron Trigger**
1. In Jenkins, a pipeline must run at least once for it to read the Jenkinsfile and register the triggers block. Click Build Now manually on the left menu.
2. Click the #1 build history item and select Console Output.
3. Verify that Jenkins successfully masks the token, logs into the provider, and executes npx --yes renovate your-repo/target.
4. Refresh the Jenkins page to confirm that build #2 triggers automatically based on your configured schedule.

*Note: The trigger comes from the schedule you chose in `ruckus renovate init` (default: every day at 23:59, Asia/Jakarta). To change it later, edit the `cron(...)` line in `Jenkinsfile.renovate` on the development branch.*

*The Renovate settings are embedded in the Jenkinsfile's `environment` block, so no `renovate.json` is needed in the repository. The target branch is fixed in the Jenkinsfile when `automate` runs; if the development branch is renamed, update `RENOVATE_BASE_BRANCH_PATTERNS` (and `RENOVATE_BASE_BRANCHES`) there. Both names are sent so older and newer Renovate versions understand the setting.*

## Contributing to Ruckus

If you are developing Ruckus locally:
1. Clone the repository and run `npm install`.
2. Run `npm run build` to compile TypeScript and copy JSON assets.
3. Test locally by running `npm link` in the project folder, and run `ruckus` in a test project. 
*(Remember to unlink and clear `node_modules` before testing the Git installation process again).*