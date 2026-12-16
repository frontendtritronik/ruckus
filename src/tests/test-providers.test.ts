import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';
import { validateTestProviders } from '../config/test-providers.js';

const tempDirs: string[] = [];

function createWorkspace(testProviders?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-test-providers-'));
  tempDirs.push(dir);
  write(
    dir,
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        jsx: 'react-jsx',
        strict: true,
        paths: { '@/*': ['./src/*'] },
      },
    })
  );
  if (testProviders !== undefined) {
    write(dir, 'ruckus.json', JSON.stringify({ includeTests: true, testProviders }, null, 2));
  }
  return dir;
}

function write(dir: string, relativePath: string, content: string): string {
  const full = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const REPLIT_PROVIDER = {
  name: 'replit',
  module: '@replit/some-sdk',
  hooks: ['useReplitAuth'],
  imports: [
    { from: '@replit/some-sdk', named: ['ReplitProvider'] },
    { from: './src/test/replit-test-client', named: ['createTestReplitClient', 'resetReplit'] },
  ],
  setup: 'const replitClient = createTestReplitClient();',
  wrap: '<ReplitProvider client={replitClient}>{children}</ReplitProvider>',
  reset: 'resetReplit();',
  unitDefault: '{ user: null, isLoggedIn: false, login: vi.fn() }',
};

function writeReplitAccount(ws: string): string {
  return write(
    ws,
    'src/account/account-panel.tsx',
    `import { useReplitAuth } from '@replit/some-sdk'
export function AccountPanel() {
  const { user, login } = useReplitAuth()
  return (
    <section>
      <h2>Account</h2>
      {user ? <p>Signed in</p> : <button onClick={() => login()}>Sign in</button>}
    </section>
  )
}`
  );
}

/** App-level React Context behind a custom hook: integration cannot provide it by itself. */
function writeAuthContextFeature(ws: string): string {
  write(
    ws,
    'src/auth/auth-context.tsx',
    `import { createContext, useContext } from 'react'
type Auth = { userName: string; logout: () => void }
export const AuthContext = createContext<Auth | null>(null)
export function useAuth() {
  const value = useContext(AuthContext)
  if (!value) throw new Error('useAuth must be used within AuthProvider')
  return value
}`
  );
  return write(
    ws,
    'src/profile/profile-header.tsx',
    `import { useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/auth-context'
export function ProfileHeader() {
  const navigate = useNavigate()
  const { userName, logout } = useAuth()
  return (
    <header>
      <h1>Profile</h1>
      <p>{userName}</p>
      <button onClick={() => { logout(); navigate('/') }}>Log out</button>
    </header>
  )
}`
  );
}

describe('ruckus.json testProviders validation', () => {
  it('accepts a complete entry and normalizes single statements to lists', () => {
    const { providers, diagnostics } = validateTestProviders([REPLIT_PROVIDER], '/project');
    expect(diagnostics).toEqual([]);
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({
      name: 'replit',
      module: '@replit/some-sdk',
      setup: ['const replitClient = createTestReplitClient();'],
      reset: ['resetReplit();'],
      configDir: '/project',
    });
  });

  it('reports every problem in an entry instead of guessing', () => {
    const { providers, diagnostics } = validateTestProviders(
      [
        { wrap: '<P>no slot</P>', warp: 'typo' },
        { module: 'x', wrap: '<P>{children}</Q>' },
        { module: 'y', hooks: ['notAHook'], unitDefault: { useOther: '{}' } },
        { module: 'z', imports: [{ from: 'z' }], setup: 'const = 1;' },
      ],
      '/project'
    );
    expect(providers).toEqual([]);
    const messages = diagnostics.map((d) => d.message).join('\n');
    expect(diagnostics.every((d) => d.code === 'TEST_PROVIDER_CONFIG_INVALID')).toBe(true);
    expect(messages).toContain('testProviders[0]: unknown key "warp"');
    expect(messages).toContain('testProviders[0]: "module" is required');
    expect(messages).toContain('testProviders[0]: "wrap" must contain {children} exactly once');
    expect(messages).toContain('testProviders[1]: "wrap" is not valid JSX');
    expect(messages).toContain('testProviders[2]: "hooks" entries must be hook names starting with "use": notAHook');
    expect(messages).toContain('testProviders[3]: "imports[0]" must import something');
    expect(messages).toContain('testProviders[3]: "setup" statement "const = 1;" is not valid');
  });

  it('stops generation with the config errors when ruckus.json is invalid', () => {
    const ws = createWorkspace([{ module: '@replit/some-sdk', wrap: '<ReplitProvider />' }]);
    const componentPath = writeReplitAccount(ws);
    const res = runCreateTest({
      componentPath,
      mode: 'advanced',
      type: 'integration',
      dryRun: true,
      configPath: path.join(ws, 'ruckus.json'),
    });
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('Invalid "testProviders"');
    expect(res.output).toContain('"wrap" must contain {children} exactly once');
  });

  it('ignores testProviders outside Advanced mode', () => {
    const ws = createWorkspace('not an array');
    const componentPath = write(ws, 'src/title.tsx', `export function Title() { return <h1>Hi</h1> }`);
    const res = runCreateTest({ componentPath, mode: 'basic', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
    expect(res.exitCode).toBe(0);
  });
});

describe('declared providers in Advanced integration', () => {
  it('mounts a third-party SDK provider from its declared setup, wrap and reset', () => {
    const ws = createWorkspace([REPLIT_PROVIDER]);
    const componentPath = writeReplitAccount(ws);
    const res = runCreateTest({
      componentPath,
      mode: 'advanced',
      type: 'integration',
      dryRun: true,
      configPath: path.join(ws, 'ruckus.json'),
    });
    expect(res.exitCode, res.output).toBe(0);
    const code = res.generatedCode!;

    expect(code).toContain(`import { ReplitProvider } from '@replit/some-sdk';`);
    // Config paths are relative to ruckus.json, rebased to the test file
    expect(code).toContain(`import { createTestReplitClient, resetReplit } from '../test/replit-test-client';`);
    expect(code).toContain('    const replitClient = createTestReplitClient();');
    expect(code).toContain(
      '    const wrapped = <ReplitProvider client={replitClient}>{ui}</ReplitProvider>;'
    );
    expect(code).toContain('    return render(wrapped);');
    expect(code).toContain('    resetReplit();');
    // The provider's hooks run for real
    expect(code).not.toContain(`vi.mock('@replit/some-sdk'`);
    expect(code).toContain('renders Account heading with real providers');
  });

  it('refuses an app Context it cannot provide, and mounts it once declared (matched through an alias)', () => {
    const undeclared = createWorkspace();
    const refused = runCreateTest({
      componentPath: writeAuthContextFeature(undeclared),
      mode: 'advanced',
      type: 'integration',
      dryRun: true,
      configPath: path.join(undeclared, 'ruckus.json'),
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain('useAuth');

    const ws = createWorkspace([
      {
        name: 'auth',
        module: '@/auth/auth-context',
        imports: [{ from: '@/auth/auth-context', named: ['AuthContext'] }],
        wrap: "<AuthContext.Provider value={{ userName: 'Ada', logout: () => {} }}>{children}</AuthContext.Provider>",
        unitDefault: "{ userName: 'Ada', logout: vi.fn() }",
      },
    ]);
    const res = runCreateTest({
      componentPath: writeAuthContextFeature(ws),
      mode: 'advanced',
      type: 'integration',
      dryRun: true,
      configPath: path.join(ws, 'ruckus.json'),
    });
    expect(res.exitCode, res.output).toBe(0);
    const code = res.generatedCode!;
    expect(code).toContain(`import { AuthContext } from '@/auth/auth-context';`);
    // Declared providers sit inside the router, so they may use it
    expect(code).toContain(
      `const wrapped = <AuthContext.Provider value={{ userName: 'Ada', logout: () => {} }}>{ui}</AuthContext.Provider>;`
    );
    // navigate('/') is asserted, so the component is mounted elsewhere and "/" renders the probe
    expect(code).toContain(
      '<MemoryRouter initialEntries={["/__component__"]}><Routes><Route path="/__component__" element={wrapped} /><Route path="*" element={<LocationProbe />} /></Routes></MemoryRouter>'
    );
    expect(code).not.toContain(`vi.mock('../auth/auth-context'`);
  });
});

describe('declared providers in Advanced unit', () => {
  it('mocks the declared hooks with unitDefault and renders without the provider', () => {
    const ws = createWorkspace([REPLIT_PROVIDER]);
    const res = runCreateTest({
      componentPath: writeReplitAccount(ws),
      mode: 'advanced',
      type: 'unit',
      dryRun: true,
      configPath: path.join(ws, 'ruckus.json'),
    });
    expect(res.exitCode, res.output).toBe(0);
    const code = res.generatedCode!;
    expect(code).toContain(`vi.mock('@replit/some-sdk', () => ({`);
    expect(code).toContain('useReplitAuth: vi.fn(() => ({ user: null, isLoggedIn: false, login: vi.fn() })),');
    expect(code).toContain(
      'vi.mocked(useReplitAuth).mockReturnValue(({ user: null, isLoggedIn: false, login: vi.fn() }) as any);'
    );
    expect(code).not.toContain('ReplitProvider');
    expect(code).not.toContain('renderWithProviders');
  });

  it('falls back to {} with a warning when unitDefault is missing', () => {
    const { unitDefault: _omit, ...withoutDefault } = REPLIT_PROVIDER;
    const ws = createWorkspace([withoutDefault]);
    const res = runCreateTest({
      componentPath: writeReplitAccount(ws),
      mode: 'advanced',
      type: 'unit',
      dryRun: true,
      configPath: path.join(ws, 'ruckus.json'),
    });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain('useReplitAuth: vi.fn(() => ({})),');
    expect(res.output).toContain('[TEST_PROVIDER_NO_UNIT_DEFAULT]');
  });
});

describe('undeclared package hooks', () => {
  it('warns that the hook runs unmocked and points to testProviders', () => {
    const ws = createWorkspace();
    const res = runCreateTest({
      componentPath: writeReplitAccount(ws),
      mode: 'advanced',
      type: 'unit',
      dryRun: true,
      configPath: path.join(ws, 'ruckus.json'),
    });
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain('[PACKAGE_HOOK_NOT_REGISTERED]');
    expect(res.output).toContain('declare "@replit/some-sdk" in ruckus.json "testProviders"');
    expect(res.generatedCode).not.toContain(`vi.mock('@replit/some-sdk'`);
  });
});

describe('built-in providers from the guaranteed dependency list', () => {
  function writeFormField(ws: string): string {
    return write(
      ws,
      'src/forms/email-field.tsx',
      `import { useFormContext } from 'react-hook-form'
export function EmailField() {
  const { register } = useFormContext()
  return (
    <div>
      <h3>Contact</h3>
      <label htmlFor="email">Email</label>
      <input id="email" {...register('email')} />
    </div>
  )
}`
    );
  }

  it.each(['unit', 'integration'] as const)(
    'renders react-hook-form context hooks inside a real FormProvider (%s)',
    (type) => {
      const ws = createWorkspace();
      const res = runCreateTest({
        componentPath: writeFormField(ws),
        mode: 'advanced',
        type,
        dryRun: true,
        configPath: path.join(ws, 'ruckus.json'),
      });
      expect(res.exitCode, res.output).toBe(0);
      const code = res.generatedCode!;
      expect(code).toContain(`import { FormProvider, useForm } from 'react-hook-form';`);
      expect(code).toContain(`import type { ReactElement, ReactNode } from 'react';`);
      expect(code).toContain('    const methods = useForm();');
      expect(code).toContain('    return <FormProvider {...methods}>{children}</FormProvider>;');
      expect(code).toContain('    const wrapped = <FormHost>{ui}</FormHost>;');
      expect(code).toContain('renderWithProviders(<EmailField />)');
      expect(code).not.toContain(`vi.mock('react-hook-form'`);
      expect(res.output).not.toContain('PACKAGE_HOOK_NOT_REGISTERED');
    }
  );

  it('needs no provider when the component creates the form with useForm()', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/forms/signup-form.tsx',
      `import { useForm, useWatch } from 'react-hook-form'
export function SignupForm() {
  const { register, control } = useForm()
  const email = useWatch({ control, name: 'email' })
  return (
    <form>
      <h2>Sign up</h2>
      <label htmlFor="email">Email</label>
      <input id="email" {...register('email')} />
      <p>{email}</p>
    </form>
  )
}`
    );
    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).not.toContain('FormHost');
    expect(res.generatedCode).not.toContain(`vi.mock('react-hook-form'`);
    expect(res.output).not.toContain('PACKAGE_HOOK_NOT_REGISTERED');
  });

  it('treats provider-free packages (Base UI, TanStack Table/Virtual, ...) as known', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/ui/rows.tsx',
      `import { useRender } from '@base-ui/react/use-render'
import { useReactTable, getCoreRowModel } from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
export function Rows() {
  const el = useRender({ render: <span /> })
  const table = useReactTable({ data: [], columns: [], getCoreRowModel: getCoreRowModel() })
  const v = useVirtualizer({ count: 0, getScrollElement: () => null, estimateSize: () => 20 })
  return <section><h2>Rows</h2>{el}{table.getRowModel().rows.length}{v.getTotalSize()}</section>
}`
    );
    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).not.toContain('PACKAGE_HOOK_NOT_REGISTERED');
    expect(res.generatedCode).not.toContain('vi.mock(');
  });

  it('gives the i18n mock an i18n object so language switchers render', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/i18n/language-label.tsx',
      `import { useTranslation } from 'react-i18next'
export function LanguageLabel() {
  const { t, i18n } = useTranslation()
  return <div><h2>Language</h2><p>{t('current')}: {i18n.language}</p><button onClick={() => i18n.changeLanguage('id')}>ID</button></div>
}`
    );
    for (const type of ['unit', 'integration'] as const) {
      const res = runCreateTest({ componentPath, mode: 'advanced', type, dryRun: true, configPath: path.join(ws, 'ruckus.json') });
      expect(res.exitCode, res.output).toBe(0);
      expect(res.generatedCode).toContain(
        "useTranslation: vi.fn(() => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: vi.fn() } })),"
      );
    }
  });
});
