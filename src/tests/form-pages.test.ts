import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';

/**
 * Translated form pages shaped like dummy-cakra's ForgotPassword: the request is a method of
 * an exported object (`authProvider.forgotPassword`), every text is `t('key')`, and the form
 * is built from shadcn/ui `Form*` components over react-hook-form.
 */

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-form-pages-'));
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
  write(dir, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '19.0.0' } }));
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

function generate(file: string, type: 'unit' | 'integration') {
  return runCreateTest({ componentPath: file, mode: 'advanced', type, dryRun: true, configPath: path.join(path.dirname(file), 'ruckus.json') });
}

/** `control` is the markup inside <FormControl>: the input itself, or a wrapper around it. */
function writeForgotPassword(ws: string, control: string): string {
  write(
    ws,
    'src/providers/authProvider.ts',
    `export const authProvider = {
  login: async (email: string) => ({ success: true, email }),
  forgotPassword: async (email: string) => ({ success: true, email }),
}`
  );
  write(
    ws,
    'src/components/ui/form.tsx',
    `import type { ReactNode } from 'react'
export const Form = (p: { children?: ReactNode }) => <>{p.children}</>
export const FormField = (p: { name: string; control?: unknown; render: (a: { field: object }) => ReactNode }) => <>{p.render({ field: {} })}</>
export const FormItem = (p: { children?: ReactNode }) => <div>{p.children}</div>
export const FormLabel = (p: { children?: ReactNode }) => <label>{p.children}</label>
export const FormControl = (p: { children?: ReactNode }) => <>{p.children}</>`
  );
  write(ws, 'src/components/ui/input.tsx', `export const Input = (p: { placeholder?: string }) => <input {...p} />`);
  write(ws, 'src/components/ui/button.tsx', `import type { ReactNode } from 'react'
export const Button = (p: { type?: 'submit'; children?: ReactNode }) => <button {...p} />`);
  write(
    ws,
    'src/auth/useForgotPassword.ts',
    `import { useMutation } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import { authProvider } from '@/providers/authProvider'
export const useForgotPassword = () => {
  const mutation = useMutation({
    mutationFn: async (values: { email: string }) => {
      const response = await authProvider.forgotPassword(values.email)
      return response
    },
  })
  const form = useForm({ defaultValues: { email: '' } })
  return { form, mutation }
}`
  );
  return write(
    ws,
    'src/auth/ForgotPassword.tsx',
    `import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Form, FormControl, FormField, FormItem, FormLabel } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { useForgotPassword } from './useForgotPassword'

export const ForgotPasswordPage = () => {
  const { t } = useTranslation()
  const { form, mutation } = useForgotPassword()
  return (
    <div>
      <h2>{t('forgotPassword.title')}</h2>
      <Form {...form}>
        <form onSubmit={form.handleSubmit((v) => mutation.mutate(v))}>
          <FormField
            control={form.control}
            name="email"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  {t('forgotPassword.email')}
                  <span>*</span>
                </FormLabel>
                <FormControl>
                  ${control}
                </FormControl>
              </FormItem>
            )}
          />
          <Button type="submit">{mutation.isPending ? t('forgotPassword.submitting') : t('forgotPassword.submit')}</Button>
        </form>
      </Form>
    </div>
  )
}`
  );
}

describe('translated form pages (integration)', () => {
  it('mocks a request made through a method of an exported object, keeping the rest of it', () => {
    const ws = createWorkspace();
    const file = writeForgotPassword(ws, `<Input placeholder={t('forgotPassword.emailPlaceholder')} {...field} />`);
    const res = generate(file, 'integration');
    expect(res.exitCode, res.output).toBe(0);
    const out = res.generatedCode!;
    expect(out).toContain(`import { authProvider } from '../providers/authProvider';`);
    expect(out).toContain(`const actual = await importOriginal<typeof import('../providers/authProvider')>();`);
    expect(out).toContain('authProvider: { ...actual.authProvider, forgotPassword: vi.fn() },');
    expect(out).toContain('vi.mocked(authProvider.forgotPassword).mockReset();');
    expect(out).toContain('await waitFor(() => expect(authProvider.forgotPassword).toHaveBeenCalledTimes(1));');
    expect(res.output).toContain('calls authProvider.forgotPassword when the form is submitted');
  });

  it('reads t("key") as the key, the text the test sees with i18n returning keys', () => {
    const ws = createWorkspace();
    const file = writeForgotPassword(ws, `<Input placeholder={t('forgotPassword.emailPlaceholder')} {...field} />`);
    const out = generate(file, 'integration').generatedCode!;
    expect(out).toContain(`screen.findByRole('heading', { name: "forgotPassword.title" })`);
    // the idle label of `{isPending ? t('…submitting') : t('…submit')}`
    expect(out).toContain(`screen.getByRole('button', { name: "forgotPassword.submit" })`);
  });

  it('labels the input <FormControl> wraps directly, with the whole label text', () => {
    const ws = createWorkspace();
    const file = writeForgotPassword(ws, `<Input placeholder={t('forgotPassword.emailPlaceholder')} {...field} />`);
    const out = generate(file, 'integration').generatedCode!;
    // `<FormField name="email">` makes the value an email, so a schema such as z.string().email() accepts it
    expect(out).toContain(`await user.type(screen.getByLabelText("forgotPassword.email*"), "user@example.com");`);
  });

  it('finds the input by its placeholder when <FormControl> wraps a <div> around it', () => {
    const ws = createWorkspace();
    const file = writeForgotPassword(
      ws,
      `<div className="relative"><Input placeholder={t('forgotPassword.emailPlaceholder')} {...field} /></div>`
    );
    const out = generate(file, 'integration').generatedCode!;
    expect(out).not.toContain('getByLabelText');
    expect(out).toContain(`await user.type(screen.getByPlaceholderText("forgotPassword.emailPlaceholder"), "user@example.com");`);
  });

  it('a plain <label> also counts nested text: <label>Email<span>*</span></label>', () => {
    const ws = createWorkspace();
    write(ws, 'src/api.ts', `export const subscribe = async (email: string) => ({ ok: true, email })`);
    const file = write(
      ws,
      'src/subscribe.tsx',
      `import { useMutation } from '@tanstack/react-query'
import { subscribe } from './api'
export function Subscribe() {
  const mutation = useMutation({ mutationFn: (email: string) => subscribe(email) })
  return (
    <form onSubmit={(e) => { e.preventDefault(); mutation.mutate('a') }}>
      <h2>Newsletter</h2>
      <label htmlFor="email">Email<span>*</span></label>
      <input id="email" />
      <button type="submit">Subscribe</button>
    </form>
  )
}`
    );
    const out = generate(file, 'integration').generatedCode!;
    expect(out).toContain(`await user.type(screen.getByLabelText("Email*"), "user@example.com");`);
  });
});

describe('a hook result no value can stand in for (unit)', () => {
  it('does not suggest a ruckus.json fixture for a package object with behavior', () => {
    const ws = createWorkspace();
    write(
      ws,
      'node_modules/fake-form/package.json',
      JSON.stringify({ name: 'fake-form', version: '1.0.0', types: 'index.d.ts' })
    );
    write(
      ws,
      'node_modules/fake-form/index.d.ts',
      `export interface FormApi { values: { email: string }; submit(): void; reset(): void }
export declare function useFakeForm(): FormApi`
    );
    write(
      ws,
      'src/useSignup.ts',
      `import { useFakeForm } from 'fake-form'
export const useSignup = () => {
  const form = useFakeForm()
  return { form }
}`
    );
    const file = write(
      ws,
      'src/signup.tsx',
      `import { useSignup } from './useSignup'
export function Signup() {
  const { form } = useSignup()
  return (
    <form onSubmit={() => form.submit()}>
      <h2>Sign up</h2>
      <button type="submit">Send</button>
    </form>
  )
}`
    );
    const res = generate(file, 'unit');
    expect(res.exitCode, res.output).toBe(1);
    expect(res.output).toContain('is an object from a package, which a sample value cannot stand in for.');
    expect(res.output).toContain('A ruckus.json fixture cannot stand in for it either (fixtures are plain JSON); use --mode advanced --type integration, where the hook runs for real.');
    expect(res.output).not.toContain('Declare its result in ruckus.json');
  });
});

describe('what the hooks a page calls need (integration)', () => {
  /** A page whose view-model hook (`usePage`) runs for real in integration. */
  function writePage(ws: string, hookBody: string, hookImports: string): string {
    write(ws, 'src/page/usePage.ts', `${hookImports}\nexport const usePage = () => {\n${hookBody}\n}`);
    write(ws, 'src/page/index.ts', `export { usePage } from './usePage'`);
    return write(
      ws,
      'src/page/Page.tsx',
      `import { useTranslation } from 'react-i18next'
import { usePage } from '@/page'
export const Page = () => {
  const { t } = useTranslation()
  const { label } = usePage()
  return <div><h1>{t('page.title')}</h1><p>{label}</p></div>
}`
    );
  }

  it('mounts a router for a router hook reached through project hooks (and a re-export)', () => {
    const ws = createWorkspace();
    write(ws, 'src/hooks/useGo.ts', `import { useNavigate } from 'react-router-dom'\nexport const useGo = () => useNavigate()`);
    const file = writePage(ws, `  const go = useGo()\n  return { label: 'x', go }`, `import { useGo } from '@/hooks/useGo'`);
    const res = generate(file, 'integration');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain('<MemoryRouter initialEntries={["/"]}>');
  });

  it('refuses a provider-bound package hook reached through a project hook, naming the chain', () => {
    const ws = createWorkspace();
    const file = writePage(ws, `  const { mutate } = useLogin()\n  return { label: 'x', mutate }`, `import { useLogin } from '@refinedev/core'`);
    const res = generate(file, 'integration');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('usePage() → useLogin() from "@refinedev/core" (usePage.ts:3) only works inside <Refine>');
    expect(res.output).toContain('or use --type unit, which mocks usePage().');
    // unit mocks usePage, so useLogin never runs there
    expect(generate(file, 'unit').exitCode).toBe(0);
  });

  it('refuses a Context hook that throws without its provider, but not one whose context has a default', () => {
    const writeProviders = (ws: string) => write(
      ws,
      'src/providers/profile.tsx',
      `import { createContext, useContext } from 'react'
const ProfileContext = createContext<{ name: string } | undefined>(undefined)
export const useProfile = () => {
  const ctx = useContext(ProfileContext)
  if (!ctx) throw new Error('useProfile must be used within a ProfileProvider')
  return ctx
}
const ThemeContext = createContext({ theme: 'light' })
export const useTheme = () => {
  const ctx = useContext(ThemeContext)
  if (ctx === undefined) throw new Error('useTheme must be used within a ThemeProvider')
  return ctx
}`
    );
    // separate workspaces: parsed modules are cached by path
    const ws = createWorkspace();
    writeProviders(ws);
    const themed = writePage(ws, `  const { theme } = useTheme()\n  return { label: theme }`, `import { useTheme } from '@/providers/profile'`);
    expect(generate(themed, 'integration').exitCode).toBe(0);

    const ws2 = createWorkspace();
    writeProviders(ws2);
    const profiled = writePage(ws2, `  const { name } = useProfile()\n  return { label: name }`, `import { useProfile } from '@/providers/profile'`);
    const res = generate(profiled, 'integration');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain(
      'usePage() → useProfile() (usePage.ts:3) reads ProfileContext (created without a default value in profile.tsx) and throws outside its provider. No exported component that renders <ProfileContext.Provider> was found next to it'
    );
  });

  it('mounts a declared ruckus.json provider for such a hook', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/providers/profile.tsx',
      `import { createContext, useContext, type ReactNode } from 'react'
const ProfileContext = createContext<{ name: string } | undefined>(undefined)
export const ProfileProvider = ({ children }: { children: ReactNode }) => <ProfileContext.Provider value={{ name: 'A' }}>{children}</ProfileContext.Provider>
export const useProfile = () => {
  const ctx = useContext(ProfileContext)
  if (!ctx) throw new Error('no provider')
  return ctx
}`
    );
    write(
      ws,
      'src/ruckus.json',
      JSON.stringify({
        testProviders: [
          { module: '@/providers/profile', imports: [{ from: '@/providers/profile', named: ['ProfileProvider'] }], wrap: '<ProfileProvider>{children}</ProfileProvider>' },
        ],
      })
    );
    const file = writePage(ws, `  const { name } = useProfile()\n  return { label: name }`, `import { useProfile } from '@/providers/profile'`);
    const res = runCreateTest({ componentPath: file, mode: 'advanced', type: 'integration', dryRun: true, configPath: path.join(ws, 'src/ruckus.json') });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain('<ProfileProvider>');
  });

  it('submits with the mutation request when the hook also loads with useQuery', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/api.ts',
      `export const api = {
  verify: async (id: string) => ({ ok: true, id }),
  reset: async (password: string) => ({ ok: true, password }),
}`
    );
    write(
      ws,
      'src/useReset.ts',
      `import { useMutation, useQuery } from '@tanstack/react-query'
import { api } from './api'
export const useReset = () => {
  useQuery({ queryKey: ['verify'], queryFn: async () => await api.verify('1'), enabled: false })
  return useMutation({ mutationFn: async (password: string) => await api.reset(password) })
}`
    );
    const file = write(
      ws,
      'src/reset.tsx',
      `import { useReset } from './useReset'
export function Reset() {
  const mutation = useReset()
  return (
    <form onSubmit={(e) => { e.preventDefault(); mutation.mutate('p') }}>
      <h2>Reset</h2>
      <label htmlFor="pw">Password</label>
      <input id="pw" type="password" />
      <button type="submit">Save</button>
    </form>
  )
}`
    );
    const res = generate(file, 'integration');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toContain('calls api.reset when the form is submitted');
    expect(res.output).not.toContain('calls api.verify when the form is submitted');
  });
});

describe('a button whose text changes while it is disabled (unit)', () => {
  it('finds it by its busy text: {loading ? t("common.loading") : t("submit")}', () => {
    const ws = createWorkspace();
    const file = write(
      ws,
      'src/save.tsx',
      `import { useTranslation } from 'react-i18next'
export function Save({ loading, onSave }: { loading?: boolean; onSave: () => void }) {
  const { t } = useTranslation()
  return <button disabled={loading} onClick={onSave}>{loading ? t('common.loading') : t('form.submit')}</button>
}`
    );
    const out = generate(file, 'unit').generatedCode!;
    expect(out).toContain(`await user.click(screen.getByRole('button', { name: "form.submit" }));`);
    expect(out).toContain(`expect(screen.getByRole('button', { name: "common.loading" })).toBeDisabled();`);
  });
});

describe('fixtures for a method of an exported object', () => {
  it('accepts "authProvider.forgotPassword" as a fixtures key', async () => {
    const { loadDeclaredFixtures } = await import('../config/test-fixtures.js');
    const ws = createWorkspace();
    const config = write(ws, 'ruckus.json', JSON.stringify({ fixtures: { 'authProvider.forgotPassword': { success: true }, 'a.b.c': 1 } }));
    const loaded = loadDeclaredFixtures(config);
    expect(loaded.fixtures['authProvider.forgotPassword']).toEqual({ success: true });
    expect(loaded.diagnostics.map((d) => d.message)).toEqual(['fixtures: "a.b.c" is not a function or hook name.']);
  });
});

describe('a testProviders entry for a package, without unitDefault (unit)', () => {
  function writeLogout(ws: string): string {
    write(ws, 'node_modules/fake-auth/package.json', JSON.stringify({ name: 'fake-auth', version: '1.0.0', types: 'index.d.ts' }));
    write(
      ws,
      'node_modules/fake-auth/index.d.ts',
      `export declare function useLogout(): { mutate: () => void; isPending: boolean };
export declare function useCrumbs(): { breadcrumbs: { label: string }[] };
export declare function AuthProvider(props: { children?: unknown }): unknown;`
    );
    return write(
      ws,
      'src/header.tsx',
      `import { useCrumbs, useLogout } from 'fake-auth'
export function Header() {
  const { mutate: logout } = useLogout()
  const { breadcrumbs } = useCrumbs()
  return <div><h3>Session</h3>{breadcrumbs.map((b) => <p key={b.label}>{b.label}</p>)}<button onClick={() => logout()}>Log out</button></div>
}`
    );
  }
  const entry = (extra: Record<string, unknown> = {}) => ({
    testProviders: [
      { module: 'fake-auth', imports: [{ from: 'fake-auth', named: ['AuthProvider'] }], wrap: '<AuthProvider>{children}</AuthProvider>', ...extra },
    ],
  });

  it('keeps building the mocks from the hook types; the entry only adds the integration wrap', () => {
    const ws = createWorkspace();
    const file = writeLogout(ws);
    write(ws, 'ruckus.json', JSON.stringify(entry()));
    const res = runCreateTest({ componentPath: file, mode: 'advanced', type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
    expect(res.exitCode, res.output).toBe(0);
    const out = res.generatedCode!;
    expect(out).toContain(`...(await importOriginal<typeof import('fake-auth')>()),`);
    expect(out).toContain('useLogout: vi.fn(() => ({ mutate: vi.fn() })),');
    expect(out).toContain('useCrumbs: vi.fn(() => ({ breadcrumbs: [{ label: "Test label" }] })),');
    expect(res.output).not.toContain('TEST_PROVIDER_NO_UNIT_DEFAULT');

    const integration = runCreateTest({ componentPath: file, mode: 'advanced', type: 'integration', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
    expect(integration.generatedCode ?? integration.output).toContain('<AuthProvider>');
  });

  it('a declared unitDefault still wins', () => {
    const ws = createWorkspace();
    const file = writeLogout(ws);
    write(ws, 'ruckus.json', JSON.stringify(entry({ unitDefault: { useLogout: '{ mutate: vi.fn(), isPending: false }' } })));
    const out = runCreateTest({ componentPath: file, mode: 'advanced', type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') }).generatedCode!;
    expect(out).toContain('useLogout: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),');
    expect(out).toContain('useCrumbs: vi.fn(() => ({ breadcrumbs: [{ label: "Test label" }] })),');
  });
});

describe('Context providers in a barrel module (cakra\'s "@/providers")', () => {
  /** `@/providers` re-exports a breadcrumb and a profile context, each in its own folder. */
  function writeProviders(ws: string): void {
    write(ws, 'src/providers/index.ts', `export * from './breadcrumb'\nexport * from './profile'`);
    write(ws, 'src/providers/breadcrumb/index.ts', `export * from './context'\nexport * from './provider'\nexport * from './useBreadcrumbLabel'`);
    write(
      ws,
      'src/providers/breadcrumb/context.ts',
      `import { createContext } from 'react'
export interface BreadcrumbContextType { customLabels: Record<string, string>; setCustomLabel: (key: string, label: string) => void }
export const BreadcrumbContext = createContext<BreadcrumbContextType | undefined>(undefined)`
    );
    write(
      ws,
      'src/providers/breadcrumb/provider.tsx',
      `import React, { useState } from 'react'
import { BreadcrumbContext } from './context'
export const BreadcrumbProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [customLabels, setLabels] = useState<Record<string, string>>({})
  return <BreadcrumbContext.Provider value={{ customLabels, setCustomLabel: (k, l) => setLabels((p) => ({ ...p, [k]: l })) }}>{children}</BreadcrumbContext.Provider>
}`
    );
    write(
      ws,
      'src/providers/breadcrumb/useBreadcrumbLabel.ts',
      `import { useContext } from 'react'
import { BreadcrumbContext, type BreadcrumbContextType } from './context'
export const useBreadcrumbLabel = (): BreadcrumbContextType => {
  const context = useContext(BreadcrumbContext)
  if (!context) throw new Error('useBreadcrumbLabel must be used within a BreadcrumbProvider')
  return context
}`
    );
    write(
      ws,
      'src/providers/profile/index.tsx',
      `import { createContext, useContext, type ReactNode } from 'react'
const ProfileContext = createContext<{ name: string } | undefined>(undefined)
export function ProfileProvider({ children, name }: { children: ReactNode; name: string }) {
  return <ProfileContext.Provider value={{ name }}>{children}</ProfileContext.Provider>
}
export const useProfile = (): { name: string } => {
  const ctx = useContext(ProfileContext)
  if (!ctx) throw new Error('useProfile must be used within a ProfileProvider')
  return ctx
}`
    );
  }
  function writeFormPage(ws: string): string {
    write(
      ws,
      'src/page/useRoleForm.ts',
      `import { useEffect } from 'react'
import { useBreadcrumbLabel } from '@/providers'
export const useRoleForm = () => {
  const { setCustomLabel } = useBreadcrumbLabel()
  useEffect(() => setCustomLabel('role', 'Role'), [setCustomLabel])
  return { label: 'Role' }
}`
    );
    return write(
      ws,
      'src/page/RoleFormPage.tsx',
      `import { useRoleForm } from './useRoleForm'
export const RoleFormPage = () => {
  const { label } = useRoleForm()
  return <div><h1>Role form</h1><p>{label}</p></div>
}`
    );
  }
  const breadcrumbEntry = {
    name: 'BreadcrumbProvider',
    module: '@/providers',
    hooks: ['useBreadcrumbLabel'],
    imports: [{ from: '@/providers', named: ['BreadcrumbProvider'] }],
    wrap: '<BreadcrumbProvider>{children}</BreadcrumbProvider>',
  };
  const run = (ws: string, file: string, type: 'unit' | 'integration') =>
    runCreateTest({ componentPath: file, mode: 'advanced', type, dryRun: true, configPath: path.join(ws, 'ruckus.json') });

  it('names the provider a page hook needs and prints the entry to add', () => {
    const ws = createWorkspace();
    writeProviders(ws);
    const file = writeFormPage(ws);
    const res = run(ws, file, 'integration');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain(
      'useRoleForm() → useBreadcrumbLabel() (useRoleForm.ts:4) needs <BreadcrumbProvider> above it: useBreadcrumbLabel() reads BreadcrumbContext (created without a default value in context.ts) and throws without it.'
    );
    expect(res.output).toContain(`Add this entry to "testProviders": ${JSON.stringify(breadcrumbEntry)} Or use --type unit, which mocks useRoleForm().`);
  });

  it('the printed entry makes integration work', () => {
    const ws = createWorkspace();
    writeProviders(ws);
    const file = writeFormPage(ws);
    write(ws, 'ruckus.json', JSON.stringify({ testProviders: [breadcrumbEntry] }));
    const res = run(ws, file, 'integration');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain(`import { BreadcrumbProvider } from '@/providers';`);
    expect(res.generatedCode).toContain('<BreadcrumbProvider>');
  });

  it('says which props a provider needs', () => {
    const ws = createWorkspace();
    writeProviders(ws);
    write(ws, 'src/page/useSettings.ts', `import { useProfile } from '@/providers'\nexport const useSettings = () => {\n  const { name } = useProfile()\n  return { label: name }\n}`);
    const file = write(ws, 'src/page/Settings.tsx', `import { useSettings } from './useSettings'\nexport const Settings = () => {\n  const { label } = useSettings()\n  return <h1>{label}</h1>\n}`);
    const res = run(ws, file, 'integration');
    expect(res.output).toContain('needs <ProfileProvider> above it');
    expect(res.output).toContain('and replace "…" with the props <ProfileProvider> requires');
    expect(res.output).toContain('"wrap":"<ProfileProvider …>{children}</ProfileProvider>"');
  });

  it('an entry with "hooks" leaves the module\'s other hooks as without it, and two entries can share a module', () => {
    const ws = createWorkspace();
    writeProviders(ws);
    const file = write(
      ws,
      'src/page/Header.tsx',
      `import { useBreadcrumbLabel, useProfile } from '@/providers'
export const Header = () => {
  const { customLabels } = useBreadcrumbLabel()
  const { name } = useProfile()
  return <header><h2>Account</h2><span>{name}</span><span>{Object.keys(customLabels).length}</span></header>
}`
    );
    write(ws, 'ruckus.json', JSON.stringify({ testProviders: [breadcrumbEntry] }));
    const unit = run(ws, file, 'unit');
    expect(unit.exitCode, unit.output).toBe(0);
    // both mocked, each with a value built from its type (no unitDefault)
    expect(unit.generatedCode).toContain('useBreadcrumbLabel: vi.fn(() => ({ customLabels: {} })),');
    expect(unit.generatedCode).toMatch(/useProfile: vi\.fn\(\(\) => \(\{ name: "[^"]+" \}\)\),/);
    expect(unit.output).not.toContain('TEST_PROVIDER_NO_UNIT_DEFAULT');

    const profileEntry = { ...breadcrumbEntry, name: 'ProfileProvider', hooks: ['useProfile'], imports: [{ from: '@/providers', named: ['ProfileProvider'] }], wrap: '<ProfileProvider name="Ada">{children}</ProfileProvider>' };
    write(ws, 'ruckus.json', JSON.stringify({ testProviders: [breadcrumbEntry, profileEntry] }));
    const integration = run(ws, file, 'integration');
    expect(integration.exitCode, integration.output).toBe(0);
    expect(integration.generatedCode).toContain('<BreadcrumbProvider>');
    expect(integration.generatedCode).toContain('<ProfileProvider name="Ada">');
  });
});
