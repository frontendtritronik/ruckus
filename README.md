# Ruckus CLI

A simple Command Line Interface (CLI) built with Node.js and TypeScript.

## Prerequisites
- Node.js installed
- Git installed

## Setup & Installation

Use the package manager your project already uses: look for `pnpm-lock.yaml` (pnpm), `yarn.lock` (Yarn), or `package-lock.json` (npm) in the project root. Running a different package manager adds a second lockfile.

**npm projects** (`package-lock.json`):

1. Install:
   ```bash
   npm install --save-dev git+https://github.com/frontendtritronik/ruckus.git#main
   ```
2. Update:
   ```bash
   npm update ruckus
   ```
   If npm caches aggressively, force a fresh install:
   ```bash
   npm install --save-dev git+https://github.com/frontendtritronik/ruckus.git#main --force
   ```

**Yarn projects** (`yarn.lock`):

1. Install:
   ```bash
   yarn add -D "git+https://github.com/frontendtritronik/ruckus.git#main"
   ```
   Use the full `git+https://` address. With Yarn, the `github:` shorthand can write a `git+ssh://` URL to `yarn.lock`; `yarn install` then fails on a Jenkins agent without an SSH key. Running `npm install` in a Yarn project does not update `yarn.lock`.
2. Update:
   ```bash
   yarn upgrade ruckus
   ```

Check `yarn.lock` after installing: the `resolved` line of `ruckus` should start with `git+https://`.

**pnpm projects** (`pnpm-lock.yaml`):

```bash
pnpm add -D "git+https://github.com/frontendtritronik/ruckus.git#main"
```

Commit the updated `pnpm-lock.yaml`. To update Ruckus later, run `pnpm update ruckus`. pnpm fetches GitHub dependencies as HTTPS downloads, so `pnpm-lock.yaml` records a `https://codeload.github.com/...` address for `ruckus`.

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
- `ruckus renovate init` : Save the target repository, credential and Renovate settings (Jenkins schedule, maximum open branches, maximum new PRs per run) to `ruckus.json`. Nothing is pushed to the repository. Renovate always opens PRs by itself and never automerges, so neither is asked.
- `ruckus renovate check` : Run the Jenkins pipeline on demand on your computer: Renovate, the three Ruckus checks, and PRs only for updates that pass. `--branch renovate/<name>` re-checks one branch, `--dry-run` changes nothing. See "On-demand check" below.
- `ruckus renovate automate` : Open a PR that adds `Jenkinsfile.renovate` (cron trigger, the same Renovate settings, and the Ruckus security checks) to the development branch
- `ruckus renovate info` : Display Renovate-specific configuration info
- `ruckus renovate analyze` : Dependency impact report for a Renovate branch (run it inside a clone, on the branch). See "Dependency impact report" below.
- `ruckus renovate prepare` / `validate` / `publish` : The steps the Jenkins job runs. You normally don't run them yourself; see "How the Jenkins job decides" below.

`check` and the Jenkins job run a pinned Renovate version (currently `renovate@45.25.3`), which needs Node.js 24.22.3 or newer (the command stops with a clear message otherwise). The Jenkins job gets Node.js 24 from the `nodejs24` tool (see below).

Self-hosted servers (GitLab, Gitea, GitHub Enterprise) are supported: the API address is taken from the repository URL you give `init`.

`check` and `automate` pick the target branch with the same algorithm (`dev`, then `develop`, then `development`, then the first branch starting with `dev`) and fail with a clear message when no such branch exists. The settings travel as environment variables, so nothing is committed to the repository. Renovate still reads a Renovate config file (`renovate.json`, `.renovaterc`, `.github/renovate.json`, ...) when the repository's **default branch** has one, and its settings override the ones from Ruckus. Remove such a file; see "Upgrading from an earlier Ruckus" below.

### Code Health & Standards
- `ruckus doctor` : Run a health check on the current project setup
- `ruckus check convention` : Validate project architecture and naming conventions based on rules
  - `--json` : Output convention check results in JSON format


## Project Configuration
You can customize the CLI behavior for your specific project by creating a `ruckus.json` file in the root directory of your project. If this file is missing, the CLI will safely fall back to its default values. You can also generate the config file by running `ruckus renovate init`.
### Default Values:
```json
{
  "naming": "kebab-case",
  "featuresDirectory": "src/features",
  "includeTests": true
}
```
Supported naming strategies: kebab-case, camelCase, PascalCase, snake_case.

`ruckus renovate init` adds a `renovate` block:
```json
{
  "renovateProvider": "gitlab",
  "renovateRepoUrl": "https://gitlab.com/group/project",
  "renovate": {
    "cron": "59 23 * * *",
    "branchLimit": 10,
    "prHourlyLimit": 2
  }
}
```
`branchLimit` is the maximum number of open Renovate branches and `prHourlyLimit` the maximum number of new PRs per hour (per run for a daily schedule). Older files that still contain `autoPr` or `autoMerge` keep working: those keys are ignored and removed the next time `init` saves.

Renovate commits as `Ruckus Renovate Bot <renovate-bot@ruckus.local>`, not as the token owner. This is what lets a developer push a fix to a `renovate/*` branch without Renovate overwriting it (see "Fixing a blocked update" below). You normally don't need to change it. If your Git server only accepts commits from known email addresses (for example a GitLab push rule), add `"gitAuthor": "Name <email>"` to the `renovate` block with an allowed address that **no developer uses**, then run `ruckus renovate automate` again. `init` keeps this key.

To configure rules' in `ruckus check convention`, add this block in the `ruckus.json` file:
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

## Test Generator
Generates Vitest + React Testing Library tests (`.spec.tsx`) for a React component.

```bash
ruckus create test <component-path> [--mode basic|intermediate|advanced] [--type unit|integration] [--output <path>] [--dry-run] [--force]
```

- `--mode` defaults to `basic` and `--type` defaults to `unit`. `--type integration` is only available with `--mode advanced`.
- Existing files are never overwritten unless you pass `--force`. Use `--dry-run` to print the test without writing it.

### Providers
Many hooks only work inside a *provider*, a component higher up the tree that supplies what the hook reads. For example, `useQuery` needs a `QueryClientProvider` and `useNavigate` needs a router. Providers only matter in `--mode advanced`:

- **Unit:** hooks are mocked, so most providers are not rendered. The exception is react-hook-form, which is always rendered for real.
- **Integration:** hooks run for real inside real providers.

#### Built-in providers
These are handled without any configuration:

| Package | Hooks | `--type unit` | `--type integration` |
|---|---|---|---|
| `@tanstack/react-query` | `useQuery`, `useMutation`, custom hooks that wrap them, `useQueryClient` | Hook mocked with a default result | Real `QueryClient` (`retry: false`, new for every test). Only the API function behind `queryFn`/`mutationFn` is mocked. |
| `@tanstack/react-router` | `useNavigate`, `useParams`, ... | Hook mocked | Real test router with memory history |
| `react-router` / `react-router-dom` | `useNavigate`, ... | Hook mocked | Real `<MemoryRouter>` |
| `zustand` | Store hooks | Hook mocked with defaults based on field names | Real store, reset with `setState(getInitialState(), true)` before each test |
| `react-i18next` | `useTranslation` | Mocked: `t(key)` returns the key; `i18n` has `language`, `resolvedLanguage` and `changeLanguage` | Same partial mock (translation is outside the test) |
| `react-hook-form` | `useFormContext`, and `useController` / `useWatch` / `useFormState` / `useFieldArray` when the component doesn't call `useForm` itself | Real `<FormProvider>` around the component (hooks are not mocked) | Real `<FormProvider>` around the component |

These packages need **no provider**. Their hooks run for real and produce no warning:
- `@base-ui/react` (including subpaths such as `@base-ui/react/use-render`)
- `@tanstack/react-table`
- `@tanstack/react-virtual`
- `react-dom`
- `react-day-picker`
- `sonner`
- `i18next`
- `lucide-react`
- `react-hook-form`'s `useForm`

If a component uses a hook from any other package, it runs unmocked and the generator prints a `PACKAGE_HOOK_NOT_REGISTERED` warning. If that hook needs a provider, declare it as described below.

#### Declaring your own providers (`testProviders`)
Any provider the generator doesn't know can be declared in the `testProviders` section of `ruckus.json`. This covers third-party SDKs, your app's own React Contexts, auth or feature-flag providers, theming, and so on. The generator then handles it the same way as a built-in provider.

```json
{
  "testProviders": [
    {
      "name": "replit",
      "module": "@replit/some-sdk",
      "hooks": ["useReplitAuth"],
      "imports": [
        { "from": "@replit/some-sdk", "named": ["ReplitProvider"] },
        { "from": "./src/test/replit-test-client", "named": ["createTestReplitClient", "resetReplit"] }
      ],
      "setup": "const replitClient = createTestReplitClient();",
      "wrap": "<ReplitProvider client={replitClient}>{children}</ReplitProvider>",
      "reset": "resetReplit();",
      "unitDefault": "{ user: null, isLoggedIn: false, login: vi.fn() }"
    }
  ]
}
```

| Field | Required | Type | Description |
|---|---|---|---|
| `module` | yes | string | Where the provider's hooks are imported from. It can be a package (`@replit/some-sdk`), a tsconfig alias (`@/auth/auth-context`), or a path relative to `ruckus.json` (`./src/auth/auth-context`). For project files, the entry matches however the component spells the import (relative path or alias). |
| `name` | no | string | Label used in messages and generated comments. Defaults to `module`. It must be unique. |
| `hooks` | no | string[] | The hooks that need this provider. If omitted, the entry covers every `use*` import from `module`. Hooks from `module` that are not listed are left alone. |
| `imports` | no | `{ from, named?, default? }[]` | Imports the generated integration test needs for `setup`, `wrap` and `reset`. Each import needs `named` and/or `default`. Relative `from` paths are resolved from `ruckus.json` and rewritten for the test file's location. |
| `setup` | no | string or string[] | Statements run inside `renderWithProviders()` before rendering, so they run again for every test. Use them to create a fresh client or store. Variables they declare can be used in `wrap`. |
| `wrap` | no | string (JSX) | The provider JSX. `{children}` must appear exactly once and marks where the component goes. If omitted, nothing wraps the component (for hooks that only need `setup`, or none at all). |
| `reset` | no | string or string[] | Statements added to `beforeEach`, to clear shared module-level state between tests. |
| `unitDefault` | no | string, or `{ [hook]: string }` | The value the mocked hooks return in unit tests. Give one expression for all hooks, or one per hook. If omitted, the hooks return `{}` and a `TEST_PROVIDER_NO_UNIT_DEFAULT` warning is printed. |

**What the generator does with an entry**
- **`--type integration`**
  - The component is wrapped in `wrap`, and the hooks run for real.
  - Declared providers sit inside the router and query client, so they can use them.
  - When there are several entries, the first is outermost.
  - The generated helper looks like this:
    ```tsx
    async function renderWithProviders(ui: ReactElement) {
      const queryClient = new QueryClient({ ... });
      // replit
      const replitClient = createTestReplitClient();
      const wrapped = <ReplitProvider client={replitClient}>{ui}</ReplitProvider>;
      return render(<QueryClientProvider client={queryClient}>{wrapped}</QueryClientProvider>);
    }
    ```
- **`--type unit`:** the listed hooks are mocked with `vi.mock(module)` and return `unitDefault`. The provider itself is not rendered.
- **`--mode basic` / `intermediate`:** the section is ignored.
- **Built-in packages:** declared entries take precedence. For example, an entry for `react-i18next` with a real `I18nextProvider` replaces the built-in i18n mock.

**Example: your app's own React Context**
Without an entry, `--type integration` refuses this kind of component with `INTEGRATION_PROVIDER_UNKNOWN`.

```json
{
  "testProviders": [
    {
      "name": "auth",
      "module": "@/auth/auth-context",
      "imports": [{ "from": "@/auth/auth-context", "named": ["AuthContext"] }],
      "wrap": "<AuthContext.Provider value={{ userName: 'Ada', logout: () => {} }}>{children}</AuthContext.Provider>",
      "unitDefault": "{ userName: 'Ada', logout: vi.fn() }"
    }
  ]
}
```

**Validation**
- `ruckus.json` is read from the directory where `ruckus` runs.
- In `--mode advanced`, an invalid `testProviders` section stops generation and lists every problem with the code `TEST_PROVIDER_CONFIG_INVALID`. This catches:
  - unknown keys (typos)
  - a missing `module`
  - `{children}` missing or repeated
  - JSX or statements that don't parse
  - names that aren't hooks
  - duplicate names
- The finished test file is also re-parsed before it is written.
- Names in your snippets are not type-checked until the test runs. Keep helper code (fake clients, reset functions) in a test-only file of your project and import it with `imports`.

**Limits**
- The analyzer reads the target component and follows the custom hooks it imports. It does not read child components, so a provider needed only by a child component is not detected.
- A component that calls `useContext(SomeContext)` directly cannot be matched by an entry. Wrap the context in a custom hook (`useAuth()`) and declare the module that exports it.

## Dependency impact report

`ruckus renovate analyze` explains what a Renovate branch changes and whether your code uses it. The Jenkins pipeline runs it for every Renovate branch; you can also run it yourself:

```bash
git fetch origin
git checkout renovate/axios-1.x
ruckus renovate analyze --output impact-report   # writes dependency-impact.md and .json
```

It compares the branch with the commit where it split off your development branch (`dev`, `develop`, `development`, or `--base <branch>`), so changes merged into dev in the meantime are not counted. Both commits are read from git; nothing is checked out or changed.

For every changed dependency it reports:

- the old and new version and the update type (major, minor, patch, ...);
- which of the package's exports your code uses and exactly where (file, line, column, and whether it's a call, a JSX element or a type), found with the TypeScript compiler; also `.js`, `.jsx` and the `<script>` blocks of `.vue` / `.svelte` files, and `package.json` scripts that run the package;
- the breaking changes listed in the package's GitHub releases and `CHANGELOG.md` between the two versions, with links, and whether any of them names an API your code uses;
- changes to the published package that can break consumers (removed exports or type declarations, unmet peer dependencies, a Node.js requirement the pipeline doesn't meet, deprecation);
- every changed transitive package and the chain that pulls it in.

Supported: npm (lockfile version 2 or 3), Yarn v1, and pnpm 8 or newer (`pnpm-lock.yaml` with lockfile version 6.0 or 9.0). Yarn 2+ and pnpm 7 or older are not. In a pnpm workspace, every package is installed, scanned and compared, but the root `package.json` counts as "the project" for direct dependencies; updates Renovate makes in `pnpm-workspace.yaml` (catalogs, overrides) are recognised.

| Status | Meaning |
|--------|---------|
| `CONFIRMED_IMPACT` | Like `LIKELY_IMPACT`, and the application validation (install, test, build) failed. Blocks the update. |
| `LIKELY_IMPACT` | A breaking change in the release notes names an API your code uses. The report lists the note and every affected line. |
| `POTENTIAL_IMPACT` | The package is used and the update can break it, but the effect couldn't be tied to specific APIs: a major (or 0.x minor) update without usable release notes, a breaking note that names no API, a removed export or entry point, an unmet peer dependency, a Node.js requirement the pipeline doesn't meet, or a deprecated version. |
| `NOT_OBSERVED` | No breaking signal; the package isn't imported or called; or every breaking change in the notes names APIs and none of them is used. |
| `UNKNOWN` | Package data couldn't be loaded from the registry. Review the release notes manually. |

How release notes are read:

- Only packages your code uses are looked up, and only when their repository is on github.com. For minor and patch updates, only entries marked as breaking count (a "Breaking"/"Major Changes" heading or the word BREAKING). For major updates, entries saying something was removed, renamed or replaced also count, but notes about documentation, tooling or opt-in `unstable` features are ignored.
- Without a token, GitHub allows 60 requests per hour. Ruckus uses `RENOVATE_GITHUB_COM_TOKEN` or `GITHUB_TOKEN` if set (Jenkins provides the first from the `github-com-token-id` credential, see Step 2b). On your computer, it uses the token saved by `ruckus renovate init` when the project is on github.com. A rate limit never fails the run: the report says which notes weren't checked.
- Text quoted from release notes is cleaned before it's shown: `@mentions` and `#123` references are put in code format, so posting the report never notifies upstream authors or links to your own issues.

Package data comes from `npm view`, so the registry and credentials in your `.npmrc` apply. Options: `--no-registry` skips the registry, `--no-release-notes` skips GitHub, `--json` prints the JSON report (which also contains `impactFindings` in the format of the specification).

## On-demand check

`ruckus renovate check` runs the same pipeline as the Jenkins job, right now, on your computer. Use it when you don't want to wait for the schedule, for example right after pushing a fix to a blocked branch.

```bash
npx ruckus renovate check                                # every Renovate branch, like a scheduled Jenkins build
npx ruckus renovate check --branch renovate/axios-1.x    # one branch, like RECHECK_BRANCH
npx ruckus renovate check --dry-run                      # everything runs, nothing is pushed or posted (DRY_RUN)
```

It needs only what `ruckus renovate init` saved (repository and token) and Node.js 24.22.3 or newer. Ruckus downloads Trivy itself (checksum verified), and installs pnpm or Yarn 1 into its cache folder when your computer has no suitable version (see "pnpm and Yarn" below). Your own checkout can be on any branch: Ruckus works in its own clone.

The stages, in the same order as the Jenkins job:

| Stage | What happens |
|-------|--------------|
| Prepare | Checks Node.js, git and npm, finds or downloads Trivy, finds or installs pnpm / Yarn 1 for pnpm and Yarn projects, confirms the development branch exists, and shows the project warnings (`[!]`) |
| Renovate: update branches | Renovate creates and updates `renovate/*` branches, without opening PRs. Skipped with `--branch`. |
| Ruckus: checks | Dependency impact, vulnerabilities, install/test/build on every branch (or only the `--branch`), then the three commit statuses |
| Renovate: open PRs | Renovate opens a PR for every branch whose statuses are all green |
| Ruckus: publish | Report comments and labels, PRs for branches you fixed, the Dependency Dashboard comment |

A failing stage stops the run, as in Jenkins. Renovate's output is shortened on screen; the full logs are written next to the reports.

**Where the files go.** Nothing is written into your project. Ruckus' clone of the repository, the reports and fix guides, and the Renovate logs go to a per-user cache folder, printed at the end of every run:

- Windows: `%LOCALAPPDATA%\ruckus`
- macOS: `~/Library/Caches/ruckus`
- Linux: `~/.cache/ruckus` (or `$XDG_CACHE_HOME/ruckus`)

Trivy and its vulnerability database (about 1.9 GB unpacked), and any pnpm or Yarn that Ruckus installed (about 5 MB each), are stored there once and shared by all your projects. Set `RUCKUS_CACHE_DIR` to use another folder.

**How it differs from a Jenkins run:**

- Install, test and build run on your computer, not on the Jenkins agent, so results can differ (another operating system, your SSH keys, your `.npmrc`). Statuses posted by `check` end in "(checked locally)". Jenkins never reuses a local pass: its next run installs, tests and builds those commits on the agent, and its statuses replace the local ones.
- There is no Jenkins build page, so statuses and Dashboard rows have no report link until the next Jenkins run. The fix guides of this run are in the reports folder printed at the end.
- If another run (usually the Jenkins job) marked checks as running in the last 30 minutes, `check` stops before changing anything: two runs at once would post conflicting statuses. Wait for it to finish. If no other run is active (for example you stopped a `check` with Ctrl+C), run again with `--force`. A `--dry-run` never stops for this.
- It can take a while: every branch is installed, tested and built. Commits that already passed in Jenkins (or in an earlier `check`) are not built again.

## SonarQube Server

Connect the current project to a company SonarQube Server:

```sh
ruckus sonarqube init --url https://sonarqube.company.example --project-key my-project
ruckus sonarqube scan
```

`init` saves the server URL and project key in the current project's `ruckus.json` (or prompts for them if omitted). It can also save an analysis token in Ruckus's local credential store for scans from this computer. The token is never written to `ruckus.json`. In CI, provide `SONAR_TOKEN` as a secret; it takes precedence over the local token. The CI agent must be able to reach the server. `scan` uses the bundled official SonarScanner for NPM and needs Node.js 22.12 or newer. For SonarQube 8, run `ruckus sonarqube scan --legacy` to use the older `sonar.login` authentication path. It scans the current directory and returns the scanner's exit code. SonarQube project settings, including sources, exclusions and coverage report paths, can be placed in `sonar-project.properties` in the project root.

For TypeScript coverage, generate an LCOV report before `scan` and set `sonar.javascript.lcov.reportPaths` to its path. A scan sends analysis to SonarQube; branch and pull request analysis depend on the server edition and CI setup.

## Jenkins Automation for Renovate

`ruckus renovate automate` opens a pull request that adds `Jenkinsfile.renovate` to your development branch. The file contains everything Jenkins needs: the cron trigger you chose in `init`, the Node.js 24 tool, the Renovate settings and the Ruckus checks. Nothing is committed to `main`, and no `renovate.json` is needed. If the repository's default branch has a Renovate config file, delete it: its settings override the Jenkinsfile's, and a `prCreation` setting in it (Ruckus v1 wrote one) lets Renovate open PRs without waiting for the checks.

Renovate does not open a PR as soon as it finds an update. Ruckus first checks the update, and Renovate opens the PR only when every check passes. See "How the Jenkins job decides" below.

### Overview

| # | Where | What |
|---|-------|------|
| 0 | Terminal | `ruckus renovate init`, then `ruckus renovate automate` (opens the PR) |
| 1 | Jenkins | Install Node.js 24 as a tool named `nodejs24` |
| 1b | Nothing to do | Trivy, and pnpm or Yarn 1 when the project needs them, are installed by the job itself (optional: an administrator installs them instead) |
| 2 | Jenkins | Add the Renovate token as a credential with ID `renovate-token-id` |
| 2b | Jenkins | Optional (not needed on github.com): add a github.com token with ID `github-com-token-id` |
| 3 | Jenkins | Create a Pipeline job that reads `Jenkinsfile.renovate` |
| 4 | Jenkins | Click Build Now and check the result |
| 5 | Git provider | Merge the setup PR, then point the job at the development branch |

You can test the pipeline right away: steps 1 to 4 work before the setup PR is merged, because the job reads the Jenkinsfile from the `chore/jenkins-renovate` branch.

### Step 0: Generate the Jenkinsfile

```
ruckus renovate init       # repository, token, schedule and branch/PR limits
ruckus renovate automate   # opens a PR from chore/jenkins-renovate into your dev branch
```

- To change the schedule or settings later, run `ruckus renovate init`, then `ruckus renovate automate` again. It asks before overwriting the existing Jenkinsfile and branch, and does nothing if the file is already up to date.
- The Jenkinsfile targets the same development branch that `ruckus renovate check` uses.

### Step 1: Install Node.js 24 in Jenkins

Renovate needs Node.js 24.22.3 or newer. The Jenkinsfile requests it with `tools { nodejs 'nodejs24' }`.

1. Manage Jenkins > Plugins: install the **NodeJS** plugin.
2. Manage Jenkins > Tools > NodeJS installations > Add NodeJS.
3. Set Name to exactly `nodejs24`, tick Install automatically, and choose the latest Node.js 24.x version (24.22.3 or newer).
4. Save.

To use another tool name, edit the `tools` line in `Jenkinsfile.renovate` (or change `JENKINS_NODEJS_TOOL` in `src/core/automate/index.ts` and run `automate` again).

### Step 1b: Trivy (nothing to do)

Ruckus uses [Trivy](https://trivy.dev) to find known vulnerabilities (CVEs) in your dependencies. You don't have to install it: when the job's **Prepare** stage does not find `trivy` on the agent's `PATH`, it downloads Trivy 0.77.0 from the official GitHub release, checks the file against the SHA-256 checksum built into Ruckus, and keeps it in `.ruckus/trivy/0.77.0` in the job's workspace. Later runs reuse it (after checking it is unchanged). A download that does not match the checksum is never run.

The console shows `[✓] Trivy 0.77.0 (downloaded to .ruckus/trivy/0.77.0, checksum verified)` on the first run and `(from .ruckus/trivy/0.77.0)` after that. The download is about 50 MB and needs outbound HTTPS access to `github.com`, which the job already needs to install Ruckus. Downloads exist for Windows x64, Linux x64/ARM64 and macOS. If the agent reaches the internet through a proxy, set the node environment variables `HTTPS_PROXY` (the proxy address) and `NODE_USE_ENV_PROXY=1` (Manage Jenkins > Nodes > (agent) > Configure > Environment variables); without the second one, Node.js ignores the proxy.

An installation on the agent always wins. Install Trivy yourself only when the agent cannot reach `github.com`, or the company wants to choose the Trivy version:

- **Windows agent:** download `trivy_<version>_windows-64bit.zip` from https://github.com/aquasecurity/trivy/releases, check it against `trivy_<version>_checksums.txt`, unzip `trivy.exe` into a folder such as `C:\tools\trivy`, and add that folder to the `PATH` of the Jenkins service: in Jenkins under Manage Jenkins > Nodes > (agent) > Configure > Environment variables, name `PATH+TRIVY`, value `C:\tools\trivy` (no restart), or in the Windows system `PATH` (restart the agent service).
- **Linux agent:** follow https://trivy.dev/latest/getting-started/installation/ (apt, yum or the install script).

Trivy itself downloads its vulnerability database (about 80 MB, about 1.9 GB unpacked) when it is out of date, at most once per run, and keeps it in `.ruckus/trivy-cache` in the job's workspace. The agent needs outbound access to `mirror.gcr.io` (or `ghcr.io`) for this. Only `package.json` and the lockfile are scanned; your source code does not leave the agent.

#### pnpm and Yarn (nothing to do)

Renovate rewrites `pnpm-lock.yaml` and `yarn.lock` by running `pnpm` or `yarn` itself, so the agent needs the right one. You don't have to install it. For pnpm and Yarn projects, the **Prepare** stage looks on the agent's `PATH` first and otherwise installs one from the npm registry into `.ruckus/pnpm/<version>` or `.ruckus/yarn/<version>` (about 5 MB, once; npm checks its integrity). Renovate finds it through `.ruckus/bin`, and install/test/build uses the same tool. npm projects need nothing extra.

Which version is used:

| Project | Version |
|---------|---------|
| `package.json` has `"packageManager": "pnpm@x.y.z"` | exactly that version (also when a Renovate branch changes it) |
| `pnpm-lock.yaml` lockfile version 9.0 (pnpm 9 or newer) | pnpm 9 or newer from `PATH`, otherwise pnpm 10.34.10 |
| `pnpm-lock.yaml` lockfile version 6.0 (pnpm 8) | pnpm 8 from `PATH`, otherwise pnpm 8.15.9 |
| `yarn.lock` (Yarn v1) | Yarn 1 from `PATH`, otherwise Yarn 1.22.22 |

The console shows, for example, `[✓] pnpm 10.34.10 (installed by Ruckus to .ruckus/pnpm/10.34.10; lockfile 9.0)`. Set `"packageManager"` in `package.json` if the whole team should use one exact pnpm version.

Trivy reads development dependencies of a pnpm 8 lockfile (version 6.0) only if they are not marked `dev: true`, so Ruckus clears that mark in the copy it scans. pnpm 8 projects therefore get the same vulnerability check as all others. The lockfile in the repository is not changed.

### Step 2: Add the Renovate token to Jenkins

1. Manage Jenkins > Credentials > System > Global credentials (unrestricted) > Add Credentials.
2. Kind: **Secret text**.
3. Secret: a personal access token for the repository. It must be able to read and write code, create branches and pull/merge requests, set commit statuses, and manage issues and labels (the Dependency Dashboard is an issue; Ruckus labels PRs and comments on them). Typical scopes: GitHub `repo` (fine-grained: Contents, Pull requests, Issues and Commit statuses, all read and write); GitLab `api`; Gitea read/write for repository and issue.
4. ID: exactly `renovate-token-id`.
5. Create.

The token `ruckus renovate init` saved on your computer cannot be used by Jenkins: it is stored on your machine and can only be decrypted there. Jenkins always needs its own credential.

### Step 2b: Add a github.com token to Jenkins (optional, not needed on github.com)

Renovate reads release notes and changelogs of your dependencies from github.com, where most npm packages are hosted, and so does the Ruckus dependency impact report. Without a token, GitHub allows only 60 requests per hour, so PRs and reports often miss their release notes. The job still runs; the build log shows a warning.

Skip this step when your repository is on github.com: the token from Step 2 is used for this as well. GitHub Enterprise, GitLab and Gitea repositories benefit from it.

1. On github.com: Settings > Developer settings > Personal access tokens > **Fine-grained tokens** > Generate new token.
2. Repository access: **Public repositories (read-only)**. Do not add any other permission. Set an expiry date.
3. Copy the token.
4. In Jenkins: Manage Jenkins > Credentials > System > Global credentials (unrestricted) > Add Credentials.
5. Kind: **Secret text**. Secret: the github.com token. ID: exactly `github-com-token-id`.
6. Create.

### Step 3: Create the Pipeline job

1. Dashboard > New Item. Enter a name (for example `renovate-pipeline`), choose **Pipeline**, click OK.
2. Under Pipeline, set Definition to **Pipeline script from SCM** and SCM to **Git**.
3. Repository URL: the target repository (for example `https://gitlab.com/group/project`). For a private repository, Jenkins needs a **clone credential**, see "Clone credential for private repositories" below. Without it the URL field shows `Failed to connect to repository ... HTTP Basic: Access denied`.
4. Branches to build: `*/chore/jenkins-renovate`, the branch `automate` pushed the Jenkinsfile to. After the setup PR is merged, change it to your development branch (Step 5).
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

1. Click **Build Now**. The first build is required: Jenkins only registers the cron trigger after it has read the Jenkinsfile once. From the second build on, **Build with Parameters** shows two options:
   - `DRY_RUN`: runs every check but changes nothing (no branches, statuses, PRs or comments).
   - `RECHECK_BRANCH`: checks only this `renovate/*` branch now, for example right after pushing a fix (see "Fixing a blocked update"). Use the full name, for example `renovate/axios-1.x`, one branch per run. The stage "Renovate: update branches" is skipped, so the branch is checked exactly as you pushed it. The stage "Renovate: open PRs" still runs normally: it opens the PR if the branch is green, and it may also create or rebase other branches, which the next run checks (no PR opens for them before that).
2. Open the build and choose Console Output. A healthy run shows:
   - `node --version` printing `v24.22.3` or newer
   - the Renovate version number (from `npx renovate@45.25.3 --version`: `45.25.3`)
   - `Agent is ready.` from `ruckus renovate prepare` (or `Agent is ready, but read the N item(s) marked [!] above.` when Prepare found a project problem, see Troubleshooting)
   - unless you did Step 2b or the repository is on github.com: a `WARNING: Jenkins credential 'github-com-token-id' not found` line (harmless)
   - in the three check stages ("Ruckus: dependency impact", "Ruckus: vulnerabilities", "Ruckus: install, test, build"): one line per `renovate/*` branch with that check's result
   - in "Ruckus: decide and post statuses": one block per branch ending with `decision: PASSED`, `MANUAL_REVIEW`, `UNKNOWN` or `BLOCKED`, then a summary
   - no `ERROR` lines in the two Renovate stages
3. Check your Git provider:
   - The commits of `renovate/*` branches carry three statuses: `ruckus/dependency-impact`, `ruckus/cve-delta` and `ruckus/application`.
   - Pull/merge requests only for branches whose statuses are all green, targeting the **development branch** (not `main`), each with a "Ruckus dependency check" comment.
   - A "Dependency Dashboard" issue.
   - The build's **Artifacts** contain `ruckus-reports/`, one folder per branch with `report.md`, the impact and CVE reports, and `validation.log`. Blocked branches also get `remediation/remediation-report.md` (the fix guide) and `remediation/evidence-pack.json` (the same evidence, machine-readable).
   - When an update is blocked: a "Ruckus: updates without a PR" comment on the Dependency Dashboard issue.
4. Check the trigger: the job page (or Configure > Triggers) should now show the schedule. The next build starts by itself at the scheduled time (default: every day at 23:59, Asia/Jakarta). The timezone is set inside the cron spec, so it does not depend on the Jenkins server's timezone.

### Step 5: Merge the setup PR and switch the job to the dev branch

1. Merge the PR opened by `ruckus renovate automate`.
2. In the Jenkins job, Configure > Pipeline > Branches to build: change `*/chore/jenkins-renovate` to your development branch (for example `*/dev`) and save.

The old branch is no longer needed after the merge.

### How the Jenkins job decides

Each run has eight stages:

| Stage | What happens |
|-------|--------------|
| Prepare | Installs its own copy of Ruckus from the `main` branch of the Ruckus repository (never the one in your `package.json`), checks Node.js, npm and git, downloads Trivy if the agent has none, and installs pnpm or Yarn 1 if the project needs one the agent lacks |
| Renovate: update branches | Renovate creates and updates `renovate/*` branches. It opens no PR yet. |
| Ruckus: dependency impact | Picks the `renovate/*` branches to check, marks their three statuses "pending", and analyzes each update's impact on your code |
| Ruckus: vulnerabilities | Scans each branch and the point where it left the development branch with Trivy, and compares |
| Ruckus: install, test, build | Runs install, `test` and `build` on each branch (and on the development branch when one fails) |
| Ruckus: decide and post statuses | Combines the three results per branch, writes the reports and fix guides, and posts the three commit statuses |
| Renovate: open PRs | Renovate opens a PR for every branch whose statuses are all green (at most the "new PRs per run" from `init`) |
| Ruckus: publish | `ruckus renovate publish` adds the report comment and labels to those PRs, and opens PRs for branches you fixed (below) |

The three checks, each a commit status:

| Status | Red when |
|--------|----------|
| `ruckus/dependency-impact` | The analysis could not run, or a changed API your code uses comes with a failing install/test/build (confirmed impact). A likely or potential impact, or a major update, adds the `needs-review` label but does not block. |
| `ruckus/cve-delta` | The update adds a new HIGH or CRITICAL vulnerability (also one without a fix yet), or Trivy could not run. LOW and MEDIUM are listed for information. Vulnerabilities that already exist on the development branch never block. |
| `ruckus/application` | `npm ci` / `yarn install --frozen-lockfile` / `pnpm install --frozen-lockfile` (the package manager is picked per branch from its lockfile; with more than one lockfile, `packageManager` in `package.json` decides, else the lockfile committed first), the `test` script or the `build` script fails. Scripts that do not exist in `package.json` are skipped; the report lists what ran. No secrets are passed to these scripts. When a branch fails, the same checks run on the development branch (see "When the development branch itself is broken"). |

The result per branch:

| Result | Statuses | PR |
|--------|----------|----|
| PASSED | all green | opened |
| MANUAL_REVIEW (major update, or a likely impact on your code) | all green | opened with the `needs-review` label |
| UNKNOWN, missing evidence (for example no release notes) | all green | opened with the `needs-review` label |
| UNKNOWN, a check could not run | red | none; the next run tries again |
| UNKNOWN, the development branch fails the same check | red | none; fix the development branch first |
| BLOCKED | red | none; the branch stays listed on the Dependency Dashboard |

Each check is its own stage, so the stage view shows how long each one took, and each stage's log lists every branch's result for that check. All three checks are always run for every branch; the decision is made only in the last of the four stages.

While the checks run, each commit shows all three statuses as "pending" (for example "Scanning for new vulnerabilities…"), linked to the build's console log. The results replace them in the "decide and post statuses" stage. Running `ruckus renovate validate` yourself still does all four steps in one go.

Every branch is checked again on every run, because new vulnerabilities are published daily. Only a passed install/test/build of the same commit is reused, so unchanged branches are fast.

### When the development branch itself is broken

If the development branch already fails its own install, test or build, every Renovate branch made from it fails too, and none of those failures says anything about the update. So when a branch fails, Ruckus runs the same checks on the development commit the branch started from (the "baseline"):

| Baseline | Result |
|----------|--------|
| Passes | The update broke it: **BLOCKED**, with the fix guide |
| Fails later than the branch (for example the branch fails `npm ci`, the baseline only fails `npm run build`) | The update broke something too: **BLOCKED** |
| Fails at the same step or earlier | **The update cannot be judged.** Red status, no PR, and the guide says: fix the development branch, nothing to change on the Renovate branch. The Dashboard comment shows a warning and marks the branch "🔧 development branch broken". |

Once the development branch is fixed, branches made from the broken commit still contain the problem, because Renovate only rebases on conflicts. Ruckus notices this, because the current development branch passes while the branch's starting commit doesn't. It marks those branches "🔄 branch needs updating", and the guide gives the one way that fits the branch:

- **It has a PR:** tick the "rebase/retry" checkbox in the PR description. Renovate rebuilds the branch on its next run.
- **No PR, only Renovate's commits:** delete the branch (`git push origin --delete renovate/...`). Renovate recreates it on its next run.
- **Someone committed to it:** merge the development branch into it.

Don't delete a branch that has a PR, and don't close the PR: Renovate treats a closed PR as "skip this version" and won't recreate it. If that happened, tick the update's box under "Ignored or Blocked" on the Dependency Dashboard to get it back.

The baseline is checked only when a branch fails, and each development commit only once. Results are kept in `.ruckus/baseline-cache.json` in the job's workspace, and the logs are in the build artifacts under `ruckus-reports/_baseline/`.

### Fixing a blocked update

A blocked update has no PR. You find it in three places:

- the Dependency Dashboard issue, where Ruckus keeps one comment listing every update without a PR, why, and a "how to fix" link;
- the red `ruckus/*` status on the branch's latest commit (its link opens the report in Jenkins);
- the build artifacts: `ruckus-reports/<branch>/remediation/remediation-report.md`.

If the branch already had a PR (for example after a fix that made things worse), the same guide is posted on that PR.

The guide is specific to the problem:

| Problem | What the guide gives you |
|---------|--------------------------|
| New HIGH/CRITICAL vulnerability | The CVE, the version that fixes it, the direct dependency that pulls the package in, and the command or `overrides` / `resolutions` / pnpm `overrides` entry to use |
| Install, test or build failed | The failing command and the error lines from its log |
| A breaking change hits your code | The breaking-change notes, the files and lines that use the changed API, and the migration guide |

It always ends with the commands to reproduce the checks locally, push the fix, and re-check. The fix goes directly on Renovate's branch:

1. Check out the branch, for example `git checkout renovate/axios-1.x`, and run the commands from the guide to reproduce the failure.
2. Fix it by changing code or `package.json`. Let npm, Yarn or pnpm regenerate the lockfile; never edit it by hand. Don't delete tests or relax security settings to get green.
3. Commit with your own Git identity and push.
4. Re-check: wait for the next scheduled run, or in Jenkins use **Build with Parameters** with `RECHECK_BRANCH` set to the branch name. When all three statuses are green, Ruckus opens the PR (Renovate does not open PRs for branches a person changed) and removes the branch from the Dashboard comment.

If you would rather not take the update yet, leave the branch as it is: it stays blocked, without a PR, and Renovate moves it to a newer version when one is released, which Ruckus then checks again. If it has a PR, closing the PR tells Renovate to skip that version.

Because Renovate commits under its own bot identity, it sees your commit and leaves the branch alone from then on. It no longer rebases or updates that branch. If you close such a PR without merging, Ruckus does not open it again.

> **Upgrading from an earlier Ruckus:** branches that Renovate created before this version were committed under the token owner's name, so Renovate now treats them as edited by a person. Their PRs stay open and can be merged as usual, and Renovate posts a one-time "Edited/Blocked" comment on each. To let Renovate take a PR over again, tick its rebase/retry checkbox: Renovate rebuilds the branch on the next run. Don't close the PR (or delete its branch, which closes the PR) to reset it: Renovate treats a closed PR as "skip this version". `ruckus renovate automate` prints this notice when it upgrades a repository that has open Renovate PRs.
>
> **Upgrading from Ruckus v1:** v1's `ruckus renovate init` wrote a `renovate.json` (with `prCreation`, `automerge` and `schedule`), which may have been committed. Delete it from the repository's default branch: Renovate still reads it, and its `prCreation` lets PRs open before the checks finish. The `autoPr` / `autoMerge` keys in `ruckus.json` are ignored. Then run `ruckus renovate automate` to replace the v1 Jenkinsfile.
>
> **pnpm and Yarn projects:** Jenkinsfiles generated before pnpm support don't put `.ruckus/bin` on Renovate's `PATH`. On an agent without a suitable pnpm or Yarn 1, Renovate then cannot update the lockfile. Run `ruckus renovate automate` again to get the current Jenkinsfile.

### Troubleshooting

| Symptom | Likely cause and fix |
|---------|----------------------|
| `Tool type "nodejs" does not have an install of "nodejs24" configured` | The NodeJS plugin or tool is missing, or the name differs. See Step 1. |
| `Could not find credentials entry with ID 'renovate-token-id'` | See Step 2. The ID must match exactly and be a Secret text credential. |
| `RegExp.escape is not a function` or an "unsupported engine" error | Renovate is running on Node.js older than 24.22.3. Check that the log prints `node --version` as `v24.22.3` or newer, and update the `nodejs24` tool (Step 1). |
| `WARNING: Jenkins credential 'github-com-token-id' not found` | Optional token missing. Renovate still runs; PRs may miss release notes. See Step 2b. |
| Renovate talks to gitlab.com instead of your company GitLab | The Jenkinsfile was generated by an older Ruckus. Run `ruckus renovate automate` again so it sets `RENOVATE_ENDPOINT` from the repository URL. |
| `npx` or git cannot reach the network | The Jenkins agent needs outbound access to the npm registry and your Git host. |
| `HTTP Basic: Access denied` on the Repository URL field | Private repository without a clone credential. See "Clone credential for private repositories". |
| 401/403 from the provider | The token is expired or lacks scopes. Update the credential (Step 2). |
| PRs target `main` | A Renovate config file on the default branch can override the target branch. Delete the file (or at least its `baseBranches` / `baseBranchPatterns` entry). |
| PRs open without waiting for the three `ruckus/*` statuses | A Renovate config file on the default branch sets `prCreation` (Ruckus v1's `renovate.json` does), or an older Ruckus (before the gated `check`) ran `ruckus renovate check`. Delete the file and update Ruckus. |
| No automatic builds | Run Build Now once. Also confirm the job reads the file that contains the `triggers` block. |
| A fix you pushed to a `renovate/*` branch disappeared | The commit was made with the same email address Renovate commits as. Commit with your own identity (`git config user.email`). If you set `gitAuthor` in `ruckus.json`, it must be an address no developer uses. |
| Renovate comments "Edited/Blocked" on an older PR | Expected once after upgrading. See "Fixing a blocked update". |
| `[✗] Trivy not on PATH, and downloading it failed` | The agent cannot reach `github.com` (firewall or proxy). Allow it, or install Trivy on the agent (Step 1b). |
| `[✗] Trivy ... does not match its published checksum` | The download was changed on the way, often by a proxy that rewrites downloads. It was not used. Ask IT about the proxy, or install Trivy on the agent (Step 1b). |
| `[✗] Repo ... branch 'dev' does not exist` | The development branch was renamed or deleted. The job stops before Renovate runs, because Renovate would otherwise delete every `renovate/*` branch and close their PRs. Run `ruckus renovate automate` again. |
| `[✗] git ... (needs 2.31 or newer)` | Update Git for Windows (or git) on the agent. |
| `[!] SSH deps ... fetched over SSH` in Prepare | The lockfile fetches a dependency with a `git+ssh://` or `git@host:` address. The agent has no SSH key, so install fails on every branch (the branches show "development branch broken"). Re-add the dependency over HTTPS (for GitHub with Yarn: `yarn add -D "git+https://github.com/owner/repo.git#ref"`; with pnpm: `pnpm add -D "git+https://..."`), check that the lockfile's `resolved` line (pnpm: `repo:` / `tarball:`) starts with `git+https://` or `https://`, and commit. |
| `[!] Project ... Both package-lock.json and yarn.lock exist` in Prepare (or `pnpm-lock.yaml`) | Someone ran another package manager once. Ruckus uses the lockfile that was committed first and keeps working, but Renovate updates every lockfile. Delete the others, or set `"packageManager"` in `package.json` (for example `"yarn@1.22.22"` or `"pnpm@10.34.10"`). |
| `[✗] pnpm ... installing it failed` | The agent cannot reach the npm registry, which it also needs to install Ruckus and the project. Allow it, or install that pnpm version on the agent (it is then found on `PATH`). |
| `[!] Project ... lockfileVersion 5.4 (pnpm 7 or older)` | Ruckus reads pnpm 8 lockfiles and newer. Run `pnpm install` once with pnpm 8 or newer and commit the upgraded `pnpm-lock.yaml`. |
| Renovate PRs of a pnpm or Yarn project change `package.json` but not the lockfile | The Jenkinsfile is older than pnpm support, so Renovate could not find pnpm or Yarn on the agent. Run `ruckus renovate automate` again: the new Jenkinsfile puts `.ruckus/bin` on Renovate's `PATH`. |
| `ruckus/cve-delta` red with "Trivy ... failed" or a database error | The agent cannot download the vulnerability database. Allow outbound access to `mirror.gcr.io` / `ghcr.io`, or ask the administrator about a mirror. |
| A commit stays on "pending" | The run was interrupted (stopped, timed out, agent restarted) before the "decide and post statuses" stage, or the results could not be posted even after retries. No PR opens while a check is pending; the next run replaces the statuses. Use `RECHECK_BRANCH` to fix it right away. |
| `Statuses could not be posted` | The token from Step 2 cannot set commit statuses. Give it that permission. |
| A branch is green but no PR opened | The "new PRs per run" limit from `init` was reached; the next run opens more. Also check that no other required status on that commit is pending. |
| `check` stops with "Another run ... is checking these branches right now" | The Jenkins job (or another `check`) marked checks as running less than 30 minutes ago. Wait until it finishes. If you stopped a run yourself and nothing else is running, add `--force`. |
| Statuses end in "(checked locally)" | They were posted by `ruckus renovate check`. The next Jenkins run checks those commits again on the agent and replaces them. |
| `Branch not found` with `RECHECK_BRANCH` | Use the full branch name, for example `renovate/axios-1.x`, as shown on the Dashboard. |
| The Dashboard comment still lists a branch you fixed | It is updated when that branch is checked again: re-check it with `RECHECK_BRANCH`, or wait for the next run. |
| Every update says "development branch broken" | The development branch fails its own install, test or build. Run `npm ci` (or `yarn install --frozen-lockfile` / `pnpm install --frozen-lockfile`) and the `test` / `build` scripts on it locally (the error lines are in the guide), fix it, then update the branches as described in "When the development branch itself is broken". |
| An update disappeared after its branch was deleted | Its PR was closed with the branch, and Renovate skips closed updates. Tick it under "Ignored or Blocked" on the Dependency Dashboard. |
| `ruckus/application` red only in Jenkins | The project needs something the agent lacks (a private registry login, a browser for tests, more memory). See `validation.log` in the build artifacts. |
| Changed the schedule in `init` | Run `ruckus renovate automate` again, merge the PR, and run the job once so Jenkins picks up the new trigger. |

The target branch is fixed in the Jenkinsfile when `automate` runs. If the development branch is renamed, run `ruckus renovate automate` again (the Jenkinsfile sets both `RENOVATE_BASE_BRANCH_PATTERNS` and `RENOVATE_BASE_BRANCHES`, so older and newer Renovate versions understand it).

## Contributing to Ruckus

If you are developing Ruckus locally:
1. Clone the repository and run `npm install`.
2. Run `npm run build` to compile TypeScript and copy JSON assets.
3. Test locally by running `npm link` in the project folder, and run `ruckus` in a test project. 
*(Remember to unlink and clear `node_modules` before testing the Git installation process again).*
