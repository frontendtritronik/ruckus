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
You can customize the CLI behavior for your specific project by creating a `ruckus.json` file in the root directory of your project. Ruckus reads it from the directory you run the command in. If this file is missing, the CLI will safely fall back to its default values. `ruckus renovate init` creates the file if it does not exist yet.

### What `ruckus.json` can contain
| Key | Used by | What it does |
|---|---|---|
| `includeTests` | `ruckus create feature` | `true` (default) adds test files to a generated feature. |
| `rules` | `ruckus check convention` | Severity of each naming rule (see below). |
| `renovateProvider`, `renovateRepoUrl`, `renovate` | `ruckus renovate …` | Written by `ruckus renovate init`. `renovate` is `{ "autoPr": boolean, "autoMerge": boolean, "cron": string }`. |
| `testProviders` | `ruckus create test --mode advanced` | Providers the test generator does not know: how to render them in integration tests and what their hooks return in unit tests. See [Declaring your own providers](#declaring-your-own-providers-testproviders). |
| `fixtures` | `ruckus create test --mode intermediate` and `--mode advanced` | Data for scenarios and values for hooks the generator cannot build safely. See [Test data](#test-data-fixtures). |

A file with both test-generator sections:
```json
{
  "includeTests": true,
  "testProviders": [
    {
      "name": "refine",
      "module": "@refinedev/core",
      "imports": [
        { "from": "@refinedev/core", "named": ["Refine"] },
        { "from": "./src/test/refine-test-providers", "named": ["testDataProvider", "testAuthProvider"] }
      ],
      "wrap": "<Refine dataProvider={testDataProvider} authProvider={testAuthProvider}>{children}</Refine>",
      "unitDefault": { "useLogout": "{ mutate: vi.fn(), isPending: false }" }
    }
  ],
  "fixtures": {
    "getProfile": { "id": "u1", "name": "Ada Lovelace", "email": "ada@example.com" },
    "useTheme": { "theme": "light" }
  }
}
```

`naming` and `featuresDirectory` from earlier versions are no longer read; the feature generator uses its built-in blueprint.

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

## Test Generator
Generates Vitest + React Testing Library tests (`.spec.tsx`) for a React component.

```bash
ruckus create test <component-path> [--mode basic|intermediate|advanced] [--type unit|integration] [--output <path>] [--dry-run] [--force] [--no-run]
```

- `--mode` defaults to `basic` and `--type` defaults to `unit`. `--type integration` is only available with `--mode advanced`.
- Existing files are never overwritten unless you pass `--force`. Use `--dry-run` to print the test without writing it.
- Every scenario that was detected but not generated is listed with its reason, in the command output and as a comment at the end of the test file.

### Running the generated test
After the file is written, ruckus runs it with your project's own Vitest and prints the result. Pass `--no-run` to skip this; `--dry-run` never runs anything.

```text
Created:
C:\my-app\src\components\taskBoardPanel.spec.tsx

Running the generated test with the project's Vitest...

 ✓ src/components/taskBoardPanel.spec.tsx > TaskBoardPanel > renders summary.title 37ms
 ✓ src/components/taskBoardPanel.spec.tsx > TaskBoardPanel > submits form and calls onCreateTask 283ms
 ...
 Test Files  1 passed (1)
      Tests  8 passed (8)

Result: ✓ 8 of 8 tests passed. Status: validated.
```

| Outcome | What the CLI prints | Exit code |
|---|---|---|
| All tests pass | `Status: validated.` | `0` |
| Some tests fail | Vitest's failures, then `Status: generated, not validated.` and the command to run it again. The file is kept. | `2` |
| Not run | The reason, e.g. Vitest is not installed, or the project's Vitest `include` does not match the file. `Status: generated, not validated.` | `0` |
| Not generated | The refusal reasons; nothing is written or run. | `1` |

- Vitest is looked up in `node_modules/vitest` from the test file's folder upwards, and runs from that project root with your `vitest.config`, so `environment`, `setupFiles` and aliases apply as they do in `npm test`.
- Only the new file is run (`vitest run <file> --reporter=verbose`). The run stops after 5 minutes.
- Vitest's own output is printed as is, without colors.

### Evidence for each test
Every generated test has a comment above it that says why it exists: the pattern recognized, the source lines it was read from, and a confidence level.

```ts
  // Evidence: conditional-render at note.tsx:5 (high)
  it('renders note when provided', () => {
```

- **high**: what the test checks (a text, a label, a call) is written in the source, and the test controls every value it depends on (props, local state, mocked boundaries).
- **medium**: the test also relies on a value the generator chose for a mock, such as a page hook's result read from its source or type, or data built from a TypeScript type. The command output marks these tests with `(medium confidence: relies on a generated mock value)`. Data you declare in `"fixtures"` counts as yours and stays high.
- **low**: never written as a test. A scenario with low confidence, or without any source evidence, goes to the "Not generated" list as a draft for you to review. If every scenario of a file is a draft, nothing is written (`NO_CONFIDENT_SCENARIO`).

Line numbers point at the component file, or at the child component file for scenarios about a child. The comment names the file only, so the generated test is the same on every machine. The planned model carries a `modelVersion` (currently 2), so tools reading it can tell versions apart.

### What each mode reads
| Mode | Reads | Does not |
|---|---|---|
| `basic` | The component file's syntax only. Props types must be declared in that file (local interfaces, and their local `extends`). | Follow imports, use the type checker |
| `intermediate` | The syntax tree of the component and of files it imports by **relative path** (`./types`, `./useExpiredLink`, relative re-exports). | Use the type checker, resolve tsconfig path aliases (`@/…`) |
| `advanced` | Everything above, plus the TypeScript type checker and tsconfig path aliases. | |

In `--mode intermediate`, a bare import that `package.json` does not declare (`@/hooks/session`) is treated as a path alias. It is not opened, so:
- A props type imported through an alias is refused with `UNSUPPORTED_PROP_TYPE`. Import it by a relative path, or use `--mode advanced`.
- A hook imported through an alias needs its result declared in `"fixtures"` (it is then partially mocked with that value), unless the component does not use its result. Otherwise the file is refused with `HOOK_RESULT_NOT_MOCKABLE`.
- Project files behind an alias are not checked for browser APIs (see [Browser APIs jsdom lacks](#browser-apis-jsdom-lacks)).
- An import rendered through a member tag (`<BreadcrumbContext.Provider>`) stays real in the mock, because a `vi.fn()` has no `.Provider`.

### Providers
Many hooks only work inside a *provider*, a component higher up the tree that supplies what the hook reads. For example, `useQuery` needs a `QueryClientProvider` and `useNavigate` needs a router. Providers only matter in `--mode advanced`:

- **Unit:** hooks are mocked, so most providers are not rendered. The exception is react-hook-form, which is always rendered for real.
- **Integration:** hooks run for real inside real providers.

#### Built-in providers
These are handled without any configuration:

| Package | Hooks | `--type unit` | `--type integration` |
|---|---|---|---|
| `@tanstack/react-query` | `useQuery`, `useMutation`, custom hooks that wrap them, `useQueryClient` | Hook mocked with a default result | Real `QueryClient` (`retry: false`, new for every test). Only the request function behind `queryFn`/`mutationFn` is mocked (see [The network boundary](#the-network-boundary-integration)). |
| `@tanstack/react-router` | `useNavigate`, `useParams`, ... | Hook mocked | Real test router with memory history |
| `react-router` / `react-router-dom` | `useNavigate`, `useLocation`, ... | Hook mocked at `/`: `useNavigate` → `vi.fn()`, `useLocation` → `{ pathname: '/', … }`, `useParams` → `{}`. A component that renders router components (`<Link>`, `<Routes>`, `<Navigate>`) is rendered inside a `<MemoryRouter>`. | Real `<MemoryRouter>` |
| `zustand` | Store hooks | Hook mocked with defaults based on field names | Real store, reset with `setState(getInitialState(), true)` before each test |
| `react-i18next` | `useTranslation` | Partial mock: `t(key)` returns the key; `i18n` has `language`, `resolvedLanguage` and `changeLanguage`. The package's other exports stay real, because an app's i18n setup imports `initReactI18next`. | Same partial mock (translation is outside the test) |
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

A hook from any other package (Refine's `useLogout`, for example) gets a `PACKAGE_HOOK_NOT_REGISTERED` warning:
- **Unit:** it is mocked like a page hook (below), with a value built from its TypeScript return type, and the rest of the package stays real. If no safe value can be built (no types, or a field is an object with methods), it runs unmocked.
- **Integration:** it runs for real. If it needs a provider, declare the package as described below.

#### The network boundary (integration)
Integration tests mock only the function that sends the request. It is the call awaited in `queryFn`/`mutationFn` (or returned by a one-line arrow), imported from a project file:
- an exported function: `mutationFn: (c) => loginWithCredentials(c)` mocks `loginWithCredentials`;
- a method of an exported object: `await authProvider.forgotPassword(values.email)` mocks only `forgotPassword`. The rest of `authProvider` stays real:
  ```ts
  vi.mock('../../../../providers/authProvider', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../providers/authProvider')>();
    return { ...actual, authProvider: { ...actual.authProvider, forgotPassword: vi.fn() } };
  });
  ```
- A hook that loads with `useQuery` and submits with `useMutation` keeps the two apart: the submit scenario waits for the mutation's request, and the query's request stays pending.
- A response value for a success scenario is built from the method's declared type (`authProvider: CustomAuthProvider`). To declare one in [`fixtures`](#test-data-fixtures), use the name the test uses, e.g. `"authProvider.forgotPassword"`.
- Calls on something that is not imported (`await response.json()`) are not requests. If nothing in `queryFn`/`mutationFn` can be mocked, the file is refused with `INTEGRATION_NETWORK_BOUNDARY_UNRESOLVED`.

#### Page hooks (your own view-model hooks)
Many pages get everything from one project hook, e.g. `const { theme, loading, goToLogin } = useExpiredLink()`. Such a hook is not a query, store or Context hook, and it often calls router or Refine hooks inside. In `--mode intermediate` and in `--mode advanced --type unit`, it is mocked:
- **Value, `--mode advanced`:** built from the hook's TypeScript return type, at the call in the component (so generics such as `useDebounce(search)` resolve to `string`, and barrel imports like `@/hooks` work).
  - Only the fields the component reads are built.
  - Booleans are `false` (nothing is loading, open or done), functions are `vi.fn()`, other fields are sample values as in [Test data](#test-data-fixtures).
  - React elements are `null`, refs are `{ current: null }`, and an unused result needs no value.
- **Value, `--mode intermediate`:** read from the hook's own source, from its single `return { … }`. The hook file must be reached by relative path (see [What each mode reads](#what-each-mode-reads)).
  - `const [loading, setLoading] = useState(false)` → `loading: false`: the initial state, which is what the real hook returns on first render. Setters are `vi.fn()`.
  - Functions declared in the hook (`const goToLogin = () => …`, `useCallback`) → `vi.fn()`.
  - A field the hook gets from another call (`const { theme } = useTheme()`) is mocked only where the component's own use makes it safe: called → `vi.fn()`, rendered → `false` for flag names (`isX`, `loading`, …) and `null` otherwise.
  - Refused: the component reads into such a field (`theme.mode`) or into a field that starts as `null`, or the hook has more than one `return`.
- **Re-applied before each test**, so an override in one test cannot leak into the next.
- **Visibility:** these values decide what is on screen. With `isSuccess: false`, the heading under `!isSuccess` is asserted.
- **Click scenarios:** a visible, enabled button whose `onClick` is a hook function gets a test, e.g. `calls goToLogin from useExpiredLink when "Log In" is clicked`. It overrides the function with a `vi.fn()`, clicks the button, and asserts one call.
- **A hook that calls `useQuery`/`useMutation` but returns its own object** (`return { form, handleSubmit }`) is a page hook in unit tests too. Integration still mocks its request at the network boundary.
- **Refusal:** if no safe value can be built for a field the component reads, the file is not generated, and you get `HOOK_RESULT_NOT_MOCKABLE` with the reason.
  - When the field is a package object with methods (react-hook-form's `UseFormReturn`, a mutation result, e.g. a page that does `<Form {...form}>`), a sample would only be a set of methods returning `undefined`, and a `"fixtures"` value can't stand in either, because fixtures are plain JSON. Use `--mode advanced --type integration`, where the hook runs for real.
  - Otherwise, declare the hook's result in `"fixtures"` under the hook name, or use `--mode advanced --type integration` (from `--mode intermediate`: `--mode advanced`).
- In `--mode advanced` the generator also prints `LOCAL_HOOK_NOT_CLASSIFIED` for such a hook.
- **Integration:** the hook runs for real, so the generator follows it, and the project hooks it calls, up to 6 levels deep and through re-exports (`export { useRoleForm } from './useRoleForm'`). This covers the target's page hooks and its children's. What it finds:
  - a router hook (`useGo()` → `useNavigate()`) mounts the router; a TanStack Query hook mounts the query client;
  - a package hook that needs a provider (`useLoginPage()` → `useLogin()` from `@refinedev/core`, see [Components that are refused](#components-that-are-refused)) refuses the file with `PROVIDER_NOT_DECLARED`, unless a `testProviders` entry's `wrap` renders that provider;
  - a project hook that reads a React Context and throws without its provider (`useContext(ProfileContext)` with `createContext(undefined)` and `if (!ctx) throw …`) refuses the file with `PROVIDER_NOT_DECLARED`, unless a `testProviders` entry covers that hook. The message names the provider component (the exported component that renders `<ProfileContext.Provider>`, found next to the context) and prints the entry to add. If the provider takes required props besides `children`, the printed `wrap` has `…` for you to fill in. A context created with a default value (`createContext(initialState)`) never throws, so it is not refused.
  - The message names the chain, e.g. `useUserSettingPage() → useProfile() (useUserSettingPage.ts:39) throws outside its React Context provider, and no ruckus.json "testProviders" entry covers "@/providers".` `--type unit` is not affected: it mocks the page hook, so nothing behind it runs.

#### Child components
Child components render inside the generated test too, so their hooks matter. In `--mode advanced`, the generator follows the project components the target renders, up to 4 levels deep and 40 files.
- **Unit:** child hooks are mocked with the same defaults as the target's own hooks. That includes a child's own page hooks and package hooks, when a safe value can be built from their type (otherwise they run for real). If a child uses another hook from a module the target already mocks, that hook is added to the same `vi.mock`. A module only children use is mocked partially, because barrels and other files reach its other exports (`export * from './profile'`).
- **Integration:**
  - Child hooks run for real.
  - A child's queries and mutations are mocked at the same network boundary as the target's, and its requests stay pending.
  - Its Zustand stores are reset before each test.
  - The providers it needs (router, query client, `FormProvider`, declared providers) are added.
  - If a child's request function can't be found, or a child reads a React Context, you get an `INTEGRATION_CHILD_DEPENDENCY` warning.

#### What counts as on screen
A scenario only targets elements that are rendered in that test.
- **Conditions considered:** `{cond && …}` and `cond ? … : …` branches, and early-return guards (`if (isLoading) return <Spinner />`). Everything after a guard renders only when the guard condition is false.
- **Overlays:** content of a popover, dropdown, select, dialog, sheet, drawer, tooltip or collapsible (`PopoverContent`, `DialogContent`, …) is on screen only while it is open: with `open={isOpen}` it follows `isOpen`, with `open`, `open={true}` or `defaultOpen` it is open, otherwise it is closed.
- **JSX in a variable** (`const emptyState = <div>…</div>`) counts only where the variable is rendered as a child (`{emptyState}`), not where it is declared or passed as a prop.
- **Text that cannot be matched exactly is not asserted:**
  - text mixed with a value (`({count} permissions)`, `Retrieving {title}...`);
  - list items rendered without an element of their own (`<Fragment>{action}</Fragment>`), which merge into one text;
  - a sample that also appears in another prop (`title` and `columns[0].title`);
  - a branch with no text of its own (`{imageUrl && <img src={imageUrl} />}`);
  - for a list, only a field rendered as text (`<li>{item.label}</li>`) is asserted, not one used in attributes (`key={item.value}`).
  - Each of these is reported as a skipped scenario with its reason, e.g. `renders items from options: it is inside overlay content (a popover, dialog, menu or select) that is closed when the test renders.`
- **Values used:**
  - Unit tests use the mocked hook values.
  - Integration tests assume queries are pending, mutations are idle, and stores hold their literal initial state.
  - Anything else is unknown and never assumed.
- **Translated text:** with `const { t } = useTranslation()` from `react-i18next`, `{t('forgotPassword.title')}`, `placeholder={t('…')}` and `aria-label={t('…')}` count as the text `forgotPassword.title`, because the tests' i18n mock returns keys. So `<h2>{t('forgotPassword.title')}</h2>` gets a heading test. This does not apply when a `testProviders` entry for `react-i18next` renders real translations.
- **Guard content becomes scenarios:** text returned by a guard on `isLoading`/`isPending` or `error`/`isError` is used for the loading and error scenarios.
- **Content that needs loaded data:** it is not part of the default render. It is tested by the success scenario below, which supplies the data.

#### Forms
Form scenarios type into the fields and click the submit button (`type="submit"`).
- **Finding a field:** by its label, else by its placeholder.
  - `<label htmlFor="email">` with `id="email"`, or a `<label>` around the input. The whole label text counts: `<label>Email<span>*</span></label>` is found as `Email*`.
  - **shadcn/ui `Form` (react-hook-form):** the output of `<FormField name="email" render={({ field }) => (…)} />` (and `<Controller render>`) is read. `<FormLabel>` labels the element `<FormControl>` wraps *directly*. If `<FormControl>` wraps a `<div>` around the `<Input>`, the label's `id` lands on the `<div>`, so the input is found by its placeholder instead.
  - A field with neither a label nor a placeholder is not typed into.
- **Typed values:** by `type` (`email` → `user@example.com`, `password` → `Password123!`, `number`, `tel`, `url`). With no `type`, by the field name (`<FormField name="email">`) or label: `email`, `password`, `phone`/`mobile`, `url`/`website`. Otherwise `Test <label>`. So a schema such as `z.string().email()` accepts the value.
- **The submit button** is found by its idle text: `{isPending ? t('submitting') : t('submit')}` is `submit`.
- **A button whose text changes while it is disabled:** with `disabled={loading}` and `{loading ? 'Saving…' : 'Save'}`, the `disables button when loading is true` test looks for `Saving…`. If that text is not fixed, the scenario is listed as not generated.

#### Prop values
Props get values that render:
- **Props types** are read from the component file and through `extends` of local interfaces. `--mode intermediate` also follows a relative import (`import type { TableProps } from './types'`); `--mode advanced` also follows path aliases (`'@/types/table'`).
- **Strings, numbers, unions, objects** of known shape: sample values, e.g. `{ title: "Test title" }`. `ReactNode` props take a sample string.
- **Components** (`icon: LucideIcon`, `ComponentType`): `() => null`. **Refs**: `{ current: null }`.
- **Arrays of a type the analysis cannot see** (`AntColumnType<T>[]`, `T[]`): `[]`, which always matches the type.
- **react-hook-form props** (`form: UseFormReturn<…>`, `control: Control<…>`): the test renders the component through a `FormHost` that calls `useForm()` and passes the real form (or its `control`). The JSX shows `form={undefined as any}` as a placeholder.
- **Element props** (`ReactElement`, `JSX.Element`): `<span>Test name</span>`.
- **Other complex types** (`role: Role | null`, `DataResponse<T>`), `--mode advanced` only: a sample built from the TypeScript type. A generic type that comes down to a plain `string`, `number` or `boolean` (`name: FieldPath<TFieldValues>`) gets a sample of that kind. No value is ever made up:
  - an **optional** prop with no buildable value is left out of the render, and a scenario that needs it (`{legend && …}`) is listed as not generated;
  - a **required** prop with no buildable value refuses the file with `UNSUPPORTED_PROP_ADVANCED`. Give it a concrete type, make it optional, or test the component through a parent that passes a real value.
- `--mode intermediate` refuses complex prop types.

#### Browser APIs jsdom lacks
If the component, a project file it imports, or a UI package it renders (Radix, `cmdk`, `vaul`, Floating UI, Recharts, …) uses `ResizeObserver`, the test installs an inert stub when none exists. The same applies to `IntersectionObserver` used directly. The stub never fires, so layout-driven UI keeps its initial state.
- **`vaul` drawers:** vaul reads an element's computed `transform` when a press ends (every `user.click` inside a drawer). A browser reports `none`; jsdom reports an empty string, and vaul throws `Cannot read properties of undefined (reading 'match')`, which Vitest counts as an unhandled error. When a component renders vaul, the test makes an empty computed `transform` read as `none`. Set values are kept.
- `--mode intermediate` follows relative imports only. If a child behind a path alias needs a stub, add it to your test setup file, or use `--mode advanced`. One exception: an import Intermediate can't follow whose module is named `drawer` (`@/components/ui/drawer`, shadcn/ui's vaul drawer) gets the `transform` fix, since it changes nothing when the guess is wrong.

#### Scenarios that need data
In `--mode advanced`, some scenarios need data: a response from the server, or a result from a hook. The generator builds this data from your TypeScript types (see [Test data](#test-data-fixtures)). If it cannot build trustworthy data, the scenario is not generated. Instead, the test file ends with a comment saying why.

| Scenario | `--type unit` | `--type integration` |
|---|---|---|
| **Success state** | `renders the data useX returns`: the hook mock returns the fixture. | `shows the data once getX resolves`: the API function resolves with the fixture. |
| **Empty state** | `renders the empty state when useX returns no items`: lists in the fixture become `[]`. | The same, with the API function resolving the empty variant. Only generated when the hook returns the response unchanged. |
| **Retry** | — | `shows the data after "Retry" is clicked when getX failed`: the first request fails, and the second resolves with the fixture. |
| **Mutation result** | `shows the result when useX succeeds`: the mock is in its success state, with the fixture as `data`. | `shows the result when saveX succeeds`: the form is submitted and the API function resolves with the fixture. |
| **Navigation** | `navigates to /x when …`: `useNavigate` returns `mockNavigate`, and the test checks the arguments it is called with. | The real router is used, and the test checks `router.state.location.pathname` (TanStack Router) or a location probe (React Router). |
| **Dependent requests** | When a custom hook gets `enabled: !!a.data`, the test checks it is called with `enabled: false` while the first hook loads, and with `enabled: true` once it has data. | `does not request getB while getA is pending`, then `requests getB after getA resolves`. |

**Assertions**
- Each scenario only checks text that the data actually brings to the screen:
  - static text that is hidden before and shown after;
  - values from the fixture, such as `{user.name}`, `{notice ?? '…'}` or `` {`${count} left`} ``.
- Text that already reads the same before (an idle `Sign In` button label, for example) is not used.
- If nothing visible changes, the scenario is skipped with "nothing on screen changes when it succeeds".

**Navigation**
- These calls are detected: `navigate(...)` from `useNavigate`, called directly in an `onClick`/`onSubmit` handler, in a mutation's `onSuccess`, or after `await mutateAsync(...)`.
- Conditions on the result are respected. For `if (data.kind === 'authenticated') navigate(...)`, the fixture is the union member where `kind` is `'authenticated'`.
- The test is not generated when:
  - `navigate` runs inside `useEffect`;
  - `navigate` runs in a callback handed to a child component (for example `<TwoFactorChallenge onSuccess={…}>`);
  - in integration, the target is not a fixed path (`/users/$id`, a variable).
- When the target is `/`, the component is mounted at `/__component__`, so reaching `/` proves the navigation happened.

**Transformed responses**
- Some hooks change the response before the component sees it, for example `select: toModel` or `return toModel(await login(c))`.
- Unit tests are unaffected: the fixture is built from the hook's own result type.
- Integration tests need a server response that produces the right result after the transform. The generator does not guess what the transform does, so it skips these scenarios with a hint naming the `fixtures` key to declare.

#### Components that are refused
A part of a compound UI component can only render inside its parent part. Examples: `SelectContent` returning `<SelectPrimitive.Portal>`, or `DialogPopup` returning `<Dialog.Popup>`. A test that renders the part alone fails, so the generator refuses it in every mode with `COMPOUND_PART_NEEDS_PARENT`, and no file is written. Test it through a component that renders the whole compound.

A component is treated as a part when:
- it returns `<Ns.Part>` (directly, or through a local wrapper component);
- `Ns` is imported from a package;
- `Part` is not `Root` or `Provider`;
- the file also uses `Ns.Root`, or the package is `@base-ui/react`, `@radix-ui/*`, `@headlessui/react` or `@ark-ui/*`.

**Package components that need a provider.** Some package components only work inside a provider component above them. The generator knows these:

| Package | Components | Provider they need |
|---|---|---|
| `@refinedev/*` | all except `Refine` (e.g. `Authenticated`, `NavigateToResource`, `CanAccess`) | `<Refine>` |
| `formik` | all except `Formik` and `withFormik` (e.g. `Field`, `Form`, `ErrorMessage`) | `<Formik>` |
| `react-intl` | all except `IntlProvider` and `RawIntlProvider` (e.g. `FormattedMessage`) | `<IntlProvider>` |

In `--mode advanced`, if the component or one of its children renders such a component, and no file above it in the render chain renders the provider, the file is refused with `PROVIDER_NOT_DECLARED`. The same goes for a hook from these packages that a page hook calls (`useLoginPage()` → `useLogin()`), but only in integration, as described in [Page hooks](#page-hooks-your-own-view-model-hooks):
- `--type unit` always refuses it, because unit tests do not render providers.
- `--type integration` refuses it unless a `testProviders` entry for that package has a `wrap` that renders the provider, e.g. `"wrap": "<Refine dataProvider={dataProvider}>{children}</Refine>"`.

An app root that renders `<Refine>` itself (with `<Authenticated>` further down) is not refused.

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
| `hooks` | no | string[] | The hooks that need this provider. If omitted, the entry covers every `use*` import from `module`. Hooks from `module` that are not listed are handled as if the entry were not there. Several entries can share a `module`, each with its own `hooks` (see the barrel example below). |
| `imports` | no | `{ from, named?, default? }[]` | Imports the generated integration test needs for `setup`, `wrap` and `reset`. Each import needs `named` and/or `default`. Relative `from` paths are resolved from `ruckus.json` and rewritten for the test file's location. |
| `setup` | no | string or string[] | Statements run inside `renderWithProviders()` before rendering, so they run again for every test. Use them to create a fresh client or store. Variables they declare can be used in `wrap`. |
| `wrap` | no | string (JSX) | The provider JSX. `{children}` must appear exactly once and marks where the component goes. If omitted, nothing wraps the component (for hooks that only need `setup`, or none at all). |
| `reset` | no | string or string[] | Statements added to `beforeEach`, to clear shared module-level state between tests. |
| `unitDefault` | no | string, or `{ [hook]: string }` | The value the mocked hooks return in unit tests. Give one expression for all hooks, or one per hook. If omitted, a package's hooks get a value built from their TypeScript type, as without the entry. Other hooks (your own modules), or a hook whose type gives no safe value, return `{}`, and a `TEST_PROVIDER_NO_UNIT_DEFAULT` warning is printed. |

**When an entry applies**
- Only `--mode advanced` reads `testProviders`; Basic and Intermediate ignore it.
- An entry applies to a component (or a child it renders) that imports something from `module`. The hooks it covers are listed in `hooks`, or are every `use*` import from `module` if `hooks` is omitted.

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
- **`--type unit`:** the listed hooks are mocked with `vi.mock(module)` and return `unitDefault`; without one, see the `unitDefault` row above. The provider itself is not rendered.
- **`--mode basic` / `intermediate`:** the section is ignored.
- **Built-in packages:** declared entries take precedence. For example, an entry for `react-i18next` with a real `I18nextProvider` replaces the built-in i18n mock.

**Example: Refine and other packages whose components need a provider**
Components such as Refine's `<Authenticated>`, and hooks such as `useLogin` called by your page hooks, throw unless `<Refine>` is rendered above them, so integration refuses them with `PROVIDER_NOT_DECLARED` (see [Components that are refused](#components-that-are-refused)). An entry whose `wrap` renders the provider makes `--type integration` work. This one mirrors an app that mounts `<Refine dataProvider authProvider routerProvider>` in `App.tsx`:

```json
{
  "testProviders": [
    {
      "name": "refine",
      "module": "@refinedev/core",
      "imports": [
        { "from": "@refinedev/core", "named": ["Refine"] },
        { "from": "@refinedev/react-router", "default": "routerBindings" },
        { "from": "@/providers/authProvider", "named": ["authProvider"] },
        { "from": "@/providers/dataProvider", "named": ["dataProvider"] }
      ],
      "wrap": "<Refine dataProvider={dataProvider('http://localhost')} authProvider={authProvider} routerProvider={routerBindings}>{children}</Refine>"
    }
  ]
}
```

- Use your app's own providers, as `App.tsx` passes them. Rendering makes no requests; the URL only has to be a string.
- `routerBindings` uses the test's `<MemoryRouter>`, which sits outside declared providers.
- Without `unitDefault`, unit tests keep mocking Refine hooks (`useLogout`, `useBreadcrumb`, …) with values built from their types, as without the entry.
- Instead of your real providers, `imports` can point to a test-only file of your own with a data provider and auth provider that return fixed data.
- Any entry whose `wrap` renders `<Refine` is mounted for these components, whichever module it is declared for. One entry covers `@refinedev/core`, `@refinedev/react-router` and the other `@refinedev/*` packages.
- `--type unit` still refuses these components, because unit tests do not render providers.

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

**Example: several contexts behind one barrel (`@/providers`)**
When a page hook calls a Context hook that throws without its provider, integration refuses it and prints the entry to add:

```
- useRoleForm() → useBreadcrumbLabel() (useRoleForm.ts:40) needs <BreadcrumbProvider> above it: useBreadcrumbLabel() reads BreadcrumbContext (created without a default value in breadcrumbContext.ts) and throws without it. No ruckus.json "testProviders" entry covers "@/providers". Add this entry to "testProviders": {"name":"BreadcrumbProvider","module":"@/providers","hooks":["useBreadcrumbLabel"],…}
```

When one module re-exports several contexts, give each provider its own entry, with `hooks` naming the hooks it serves:

```json
{
  "testProviders": [
    {
      "name": "breadcrumb",
      "module": "@/providers",
      "hooks": ["useBreadcrumbLabel"],
      "imports": [{ "from": "@/providers", "named": ["BreadcrumbProvider"] }],
      "wrap": "<BreadcrumbProvider>{children}</BreadcrumbProvider>"
    },
    {
      "name": "profile",
      "module": "@/providers",
      "hooks": ["useProfile"],
      "imports": [{ "from": "@/providers", "named": ["ProfileProvider"] }],
      "wrap": "<ProfileProvider>{children}</ProfileProvider>"
    }
  ]
}
```

- Each hook uses the first entry whose `hooks` lists it. Integration mounts only the providers the component's hooks need.
- Without `hooks`, one entry would claim every hook from `@/providers`, including ones it does not provide.
- Unit tests are unchanged: without `unitDefault`, each hook is mocked with a value built from its return type.

**Validation**
- `ruckus.json` is read from the directory where `ruckus` runs. A file that is not valid JSON stops `--mode intermediate` and `--mode advanced`.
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
- A component that calls `useContext(SomeContext)` directly cannot be matched by an entry. Wrap the context in a custom hook (`useAuth()`) and declare the module that exports it.
- In unit tests, a child that renders router components such as `<Link>` still needs a router. Use `--type integration` for those components.
- Images, fonts, styles and JSON imports are never mocked. Vitest loads them the same way Vite does.

### Test data (`fixtures`)
The success, empty, mutation-result, navigation and dependent-request scenarios need data. The generator gets it in this order:

1. **Declared:** the `fixtures` section of `ruckus.json`, keyed by the API function or hook name, or `object.method` for a method of an exported object (`authProvider.forgotPassword`). Declared values always win.
2. **From types:** a value built from the TypeScript types.
   - For a hook: the type of its `select`, or else what its `queryFn`/`mutationFn` resolves to.
   - For an API function: what it resolves to.

Values built from types are deterministic and readable:

| Type | Value |
|---|---|
| `string` | Based on the property name: `email` → `"test@example.com"`, `id` → `"id-1"`, `token` → `"test-token"`, `*Url`/`avatar` → `"https://example.com/test"`, `*At`/`*Date` → `"2024-01-01T00:00:00.000Z"`; anything else → `"Test <name>"` (`policyNotice` → `"Test policy notice"`). |
| `number` / `boolean` | `1` / `true` |
| String or number literal unions | The first member, unless a condition in the component needs another one. |
| Arrays | One item. The empty-state scenario uses `[]`. |
| Discriminated unions | The member the component's condition needs (`data.kind === 'authenticated'`), otherwise the first. |
| `Date` | `new Date('2024-01-01T00:00:00.000Z')` |
| Functions | `vi.fn()` |
| Optional properties | Filled in like the others; left out only when the type refers to itself |
| `any` / `unknown` nested in an object | `null` |

**When no value is built**
- If the top-level type is `any`, `unknown` or `never`, or can't be resolved, no value is invented. The scenario is skipped with the reason, for example: `needs a data fixture: the type of the data useX(…) returns resolves to any. Declare one in ruckus.json "fixtures" under "useX".`
- The project must type-check with its own `tsconfig.json`. A type that only exists in `node_modules` resolves to `any` when the packages are not installed.

**Declaring fixtures**
Use this for realistic values, or for transformed responses:

```json
{
  "fixtures": {
    "loginWithCredentials": {
      "status": "SUCCESS",
      "data": { "token": "jwt-token-abc", "user": { "id": "1", "name": "Jane Doe", "email": "jane@example.com" } }
    },
    "useTasks": [{ "id": "t1", "title": "Write docs", "done": false }]
  }
}
```

- **Keys:**
  - An API function name: the value is the server response. It is used in integration tests, and also in unit tests when the hook returns the response unchanged.
  - A query hook name: the value is the hook's `data`. It is used in unit tests.
  - A page hook name: the value is what the hook returns, e.g. `"useLoginPage": { "form": { "onFinish": null }, "title": "Sign in" }`. It is used by `--mode intermediate` and `--mode advanced --type unit`. Fields the component calls that you leave out are added as `vi.fn()`, so leave functions out rather than writing them.
  - Use the name the hook is exported under, or the name the component imports it as.
- **When you need one:**
  - a scenario was skipped with "Declare one in ruckus.json "fixtures" under …";
  - `--mode intermediate` refuses a hook imported through a path alias (`@/hooks/use-theme`) with `HOOK_RESULT_NOT_MOCKABLE`. With a declared value, the hook is mocked with it and the rest of that module stays real;
  - a page hook whose value cannot be built safely (the component reads properties of something the hook gets from another call).
- **Values:**
  - Plain JSON.
  - The value is written into the test exactly as given, and wins over values built from types.
  - It is not checked against the types until the test runs.
  - Tests built on a declared value keep **high** confidence in their evidence comment; tests built on a value from types are marked medium.
- **Read by:** `--mode intermediate` and `--mode advanced`. `--mode basic` ignores it.
- **Validation:** `--mode intermediate` and `--mode advanced` stop with `TEST_FIXTURE_CONFIG_INVALID` when `ruckus.json` is not valid JSON, the section is not an object, or a key is not a function or hook name.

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
4. Branches to build: `*/dev` (or your preferred target branch).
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