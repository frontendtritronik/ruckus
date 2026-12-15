import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import type { Diagnostic } from '../model/diagnostic.js';

/**
 * Provider registry for `create test --mode advanced`: the `testProviders` section of
 * ruckus.json. Each entry teaches the generator one provider it does not know natively
 * (a third-party SDK, an app-level React Context, ...): which imports it covers, how to
 * mount it in an integration test, and what its hooks return when mocked in a unit test.
 *
 *   "testProviders": [{
 *     "name": "replit",
 *     "module": "@replit/some-sdk",
 *     "hooks": ["useReplitAuth"],
 *     "imports": [{ "from": "@replit/some-sdk", "named": ["ReplitProvider"] },
 *                 { "from": "./src/test/replit", "named": ["createTestReplitClient"] }],
 *     "setup": "const replitClient = createTestReplitClient();",
 *     "wrap": "<ReplitProvider client={replitClient}>{children}</ReplitProvider>",
 *     "reset": "resetReplitMocks();",
 *     "unitDefault": "{ user: null, isLoggedIn: false, login: vi.fn() }"
 *   }]
 */

export interface TestProviderImport {
  /** Package, tsconfig alias, or a path relative to ruckus.json. */
  from: string;
  named?: string[];
  default?: string;
}

export interface TestProviderDefinition {
  /** Label used in messages and generated comments. Defaults to `module`. */
  name: string;
  /** Import specifier the entry covers: package name, tsconfig alias, or path relative to ruckus.json. */
  module: string;
  /** Hooks covered by the entry. Omitted: every `use*` import from `module`. */
  hooks?: string[];
  /** Imports the generated integration test needs for `setup`, `wrap` and `reset`. */
  imports: TestProviderImport[];
  /** Statements run inside renderWithProviders() before rendering (fresh per test). */
  setup: string[];
  /** JSX wrapping the component in integration tests; `{children}` marks where it goes. Omitted: no wrapper is needed. */
  wrap?: string;
  /** Statements added to beforeEach() so module-level state does not leak between tests. */
  reset: string[];
  /** Mocked return value of the hooks in unit tests: one expression for all hooks, or one per hook. */
  unitDefault?: string | Record<string, string>;
  /** Directory of the ruckus.json that declared the entry; relative paths resolve from here. */
  configDir: string;
}

export interface TestProviderLoadResult {
  providers: TestProviderDefinition[];
  diagnostics: Diagnostic[];
}

const ALLOWED_KEYS = new Set([
  'name',
  'module',
  'hooks',
  'imports',
  'setup',
  'wrap',
  'reset',
  'unitDefault',
]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const CHILDREN_SLOT = '{children}';

/** Reads `testProviders` from a ruckus.json. A missing file or section means no custom providers. */
export function loadTestProviders(configPath: string): TestProviderLoadResult {
  if (!fs.existsSync(configPath)) return { providers: [], diagnostics: [] };

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (error) {
    return {
      providers: [],
      diagnostics: [
        configError(`${path.basename(configPath)} is not valid JSON: ${(error as Error).message}`),
      ],
    };
  }

  if (!raw || typeof raw !== 'object' || !('testProviders' in raw)) {
    return { providers: [], diagnostics: [] };
  }
  return validateTestProviders(
    (raw as Record<string, unknown>).testProviders,
    path.dirname(path.resolve(configPath))
  );
}

export function validateTestProviders(raw: unknown, configDir: string): TestProviderLoadResult {
  const providers: TestProviderDefinition[] = [];
  const diagnostics: Diagnostic[] = [];

  if (!Array.isArray(raw)) {
    return { providers, diagnostics: [configError('"testProviders" must be an array of provider entries.')] };
  }

  const seenNames = new Set<string>();
  raw.forEach((entry, index) => {
    const at = `testProviders[${index}]`;
    const errors: string[] = [];
    const fail = (message: string) => errors.push(`${at}: ${message}`);

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      diagnostics.push(configError(`${at}: must be an object.`));
      return;
    }
    const e = entry as Record<string, unknown>;

    for (const key of Object.keys(e)) {
      if (!ALLOWED_KEYS.has(key)) {
        fail(`unknown key "${key}". Allowed keys: ${Array.from(ALLOWED_KEYS).join(', ')}.`);
      }
    }

    const module = nonEmptyString(e.module);
    if (!module) fail('"module" is required: the package, alias or path the provider\'s hooks are imported from.');

    const name = e.name === undefined ? module : nonEmptyString(e.name);
    if (e.name !== undefined && !name) fail('"name" must be a non-empty string.');

    let hooks: string[] | undefined;
    if (e.hooks !== undefined) {
      if (!isStringArray(e.hooks) || e.hooks.length === 0) {
        fail('"hooks" must be a non-empty array of hook names.');
      } else {
        const bad = e.hooks.filter((h) => !/^use[A-Z0-9]/.test(h));
        if (bad.length > 0) fail(`"hooks" entries must be hook names starting with "use": ${bad.join(', ')}.`);
        hooks = e.hooks;
      }
    }

    const imports: TestProviderImport[] = [];
    if (e.imports !== undefined) {
      if (!Array.isArray(e.imports)) {
        fail('"imports" must be an array of { from, named?, default? }.');
      } else {
        e.imports.forEach((imp, i) => {
          const where = `"imports[${i}]"`;
          if (!imp || typeof imp !== 'object') return fail(`${where} must be an object.`);
          const r = imp as Record<string, unknown>;
          const from = nonEmptyString(r.from);
          if (!from) return fail(`${where} needs a "from" module.`);
          if (r.named !== undefined && (!isStringArray(r.named) || !r.named.every((n) => IDENTIFIER.test(n)))) {
            return fail(`${where}.named must be an array of identifiers.`);
          }
          if (r.default !== undefined && !(typeof r.default === 'string' && IDENTIFIER.test(r.default))) {
            return fail(`${where}.default must be an identifier.`);
          }
          const named = r.named as string[] | undefined;
          const def = r.default as string | undefined;
          if ((!named || named.length === 0) && !def) return fail(`${where} must import something ("named" or "default").`);
          imports.push({ from, named, default: def });
        });
      }
    }

    const setup = statementList(e.setup, '"setup"', fail);
    const reset = statementList(e.reset, '"reset"', fail);

    let wrap: string | undefined;
    if (e.wrap !== undefined) {
      wrap = nonEmptyString(e.wrap);
      if (!wrap) {
        fail('"wrap" must be a JSX string such as "<MyProvider>{children}</MyProvider>".');
      } else if (wrap.split(CHILDREN_SLOT).length !== 2) {
        fail(`"wrap" must contain ${CHILDREN_SLOT} exactly once, where the component is rendered.`);
      } else {
        const syntax = snippetSyntaxError(`const __wrapped = (${wrap.replace(CHILDREN_SLOT, '{null}')});`);
        if (syntax) fail(`"wrap" is not valid JSX: ${syntax}`);
      }
    }

    let unitDefault: TestProviderDefinition['unitDefault'];
    if (e.unitDefault !== undefined) {
      if (typeof e.unitDefault === 'string' && e.unitDefault.trim()) {
        unitDefault = e.unitDefault;
        const syntax = snippetSyntaxError(`const __value = (${unitDefault});`);
        if (syntax) fail(`"unitDefault" is not a valid expression: ${syntax}`);
      } else if (
        e.unitDefault &&
        typeof e.unitDefault === 'object' &&
        !Array.isArray(e.unitDefault) &&
        Object.values(e.unitDefault).every((v) => typeof v === 'string' && v.trim())
      ) {
        unitDefault = e.unitDefault as Record<string, string>;
        for (const [hook, expr] of Object.entries(unitDefault)) {
          if (hooks && !hooks.includes(hook)) fail(`"unitDefault" names "${hook}", which is not listed in "hooks".`);
          const syntax = snippetSyntaxError(`const __value = (${expr});`);
          if (syntax) fail(`"unitDefault.${hook}" is not a valid expression: ${syntax}`);
        }
      } else {
        fail('"unitDefault" must be an expression string, or an object mapping hook names to expressions.');
      }
    }

    if (name && seenNames.has(name)) fail(`duplicate provider name "${name}".`);

    if (errors.length > 0 || !module || !name) {
      for (const message of errors) diagnostics.push(configError(message));
      return;
    }
    seenNames.add(name);
    providers.push({ name, module, hooks, imports, setup, wrap, reset, unitDefault, configDir });
  });

  return { providers, diagnostics };
}

/** Return value used when a registered hook is mocked in a unit test. */
export function unitDefaultFor(provider: TestProviderDefinition, hookName: string): string | undefined {
  if (typeof provider.unitDefault === 'string') return provider.unitDefault;
  return provider.unitDefault?.[hookName];
}

function configError(message: string): Diagnostic {
  return { severity: 'error', code: 'TEST_PROVIDER_CONFIG_INVALID', message: `ruckus.json ${message}` };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string' && v.trim().length > 0);
}

function statementList(value: unknown, label: string, fail: (m: string) => void): string[] {
  if (value === undefined) return [];
  const list = typeof value === 'string' ? [value] : isStringArray(value) ? value : undefined;
  if (!list) {
    fail(`${label} must be a statement string or an array of statement strings.`);
    return [];
  }
  for (const statement of list) {
    const syntax = snippetSyntaxError(statement);
    if (syntax) fail(`${label} statement "${statement}" is not valid: ${syntax}`);
  }
  return list;
}

/** Syntax check only (names are not resolved): the generated file is validated again later. */
function snippetSyntaxError(code: string): string | undefined {
  const result = ts.transpileModule(code, {
    fileName: 'snippet.tsx',
    reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const error = (result.diagnostics ?? []).find((d) => d.category === ts.DiagnosticCategory.Error);
  return error ? ts.flattenDiagnosticMessageText(error.messageText, ' ') : undefined;
}
