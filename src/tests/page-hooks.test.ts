import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';

/**
 * Page hooks: a component that gets everything from one project hook
 * (`const { theme, loading, goToLogin } = useExpiredLink()`). Unit tests mock the hook with
 * a resting value built from its return type, instead of returning undefined (Intermediate)
 * or leaving it unmocked so the router/providers it calls crash the render (Advanced).
 */

const tempDirs: string[] = [];

function createWorkspace(config?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-page-hooks-'));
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
        baseUrl: '.',
        paths: { '@/*': ['./src/*'] },
      },
    })
  );
  if (config) write(dir, 'ruckus.json', JSON.stringify(config));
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

function generate(ws: string, componentPath: string, mode: 'intermediate' | 'advanced') {
  return runCreateTest({ componentPath, mode, type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
}

function code(ws: string, componentPath: string, mode: 'intermediate' | 'advanced'): string {
  const res = generate(ws, componentPath, mode);
  expect(res.exitCode, res.output).toBe(0);
  return res.generatedCode!;
}

/** The dummy-cakra ExpiredLink page: a view-model hook that calls a router hook inside. */
function writeExpiredLink(ws: string): string {
  write(
    ws,
    'src/hooks/use-go.ts',
    `import { useNavigate } from 'react-router-dom'
export const useGo = () => { const navigate = useNavigate(); return (to: { to: string }) => navigate(to.to) }`
  );
  write(
    ws,
    'src/auth/use-expired-link.ts',
    `import { useState } from 'react'
import { useGo } from '@/hooks/use-go'
export const useExpiredLink = () => {
  const navigate = useGo()
  const theme: 'light' | 'dark' = 'light'
  const [loading, setLoading] = useState(false)
  const [isSuccess, setIsSuccess] = useState(false)
  const handleResend = async () => { setLoading(true); setLoading(false); setIsSuccess(true) }
  const goToLogin = () => { navigate({ to: '/login' }) }
  const resetSuccess = () => { setIsSuccess(false) }
  return { theme, loading, isSuccess, handleResend, goToLogin, resetSuccess }
}`
  );
  return write(
    ws,
    'src/auth/expired-link.tsx',
    `import { useExpiredLink } from './use-expired-link'
export const ExpiredLinkPage = () => {
  const { theme, loading, isSuccess, handleResend, goToLogin } = useExpiredLink()
  return (
    <div>
      <button onClick={goToLogin}>Log In</button>
      {theme === 'dark' ? <p>Dark</p> : <p>Light</p>}
      {isSuccess ? (
        <h2>Check your email</h2>
      ) : (
        <h2>Whoops, that's an expired link</h2>
      )}
      {loading && <p>Sending...</p>}
      <button onClick={handleResend}>Resend Reset Link</button>
    </div>
  )
}`
  );
}

const EXPIRED_DEFAULT =
  '{ theme: "light", loading: false, isSuccess: false, handleResend: vi.fn(), goToLogin: vi.fn() }';

describe('page hooks in unit tests', () => {
  it('intermediate: the mock returns the fields the component reads, not undefined', () => {
    const ws = createWorkspace();
    const out = code(ws, writeExpiredLink(ws), 'intermediate');
    expect(out).toContain(`useExpiredLink: vi.fn(() => (${EXPIRED_DEFAULT})),`);
    // Re-applied per test, so an override in one test cannot leak into the next
    expect(out).toContain(`vi.mocked(useExpiredLink).mockReturnValue((${EXPIRED_DEFAULT}) as any);`);
    expect(out).toContain(`it('calls goToLogin from useExpiredLink when "Log In" is clicked', async () => {`);
    expect(out).toContain('const mockGoToLogin = vi.fn();');
    expect(out).toContain('goToLogin: mockGoToLogin');
    expect(out).toContain('expect(mockGoToLogin).toHaveBeenCalledTimes(1);');
  });

  it('advanced: the hook is mocked (its router hook never runs) and its values drive visibility', () => {
    const ws = createWorkspace();
    const res = generate(ws, writeExpiredLink(ws), 'advanced');
    expect(res.exitCode, res.output).toBe(0);
    const out = res.generatedCode!;
    expect(out).toContain(`vi.mock('./use-expired-link', () => ({`);
    expect(out).toContain(`useExpiredLink: vi.fn(() => (${EXPIRED_DEFAULT})),`);
    expect(out).not.toContain('react-router-dom');
    // isSuccess: false → the expired heading is on screen
    expect(out).toContain(`expect(screen.getByRole('heading', { name: "Whoops, that's an expired link" })).toBeInTheDocument();`);
    expect(out).toContain(`it('calls handleResend from useExpiredLink when "Resend Reset Link" is clicked', async () => {`);
    expect(res.output).toContain('Unit tests mock it with a value built from its return type');
  });

  it('a hook that uses useMutation inside but returns its own object is a page hook', () => {
    const ws = createWorkspace();
    write(ws, 'src/auth/auth.api.ts', 'export const resetPassword = async (email: string) => ({ ok: true })');
    write(
      ws,
      'src/auth/use-forgot-password.ts',
      `import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { resetPassword } from './auth.api'
export const useForgotPassword = () => {
  const [email, setEmail] = useState('')
  const mutation = useMutation({ mutationFn: (e: string) => resetPassword(e) })
  const submit = () => mutation.mutate(email)
  return { email, setEmail, submit, sent: Boolean(mutation.isSuccess) }
}`
    );
    const componentPath = write(
      ws,
      'src/auth/forgot-password.tsx',
      `import { useForgotPassword } from './use-forgot-password'
export function ForgotPassword() {
  const { sent, submit } = useForgotPassword()
  return (
    <section>
      <h1>Forgot password</h1>
      {sent && <p>Check your inbox</p>}
      <button onClick={submit}>Send link</button>
    </section>
  )
}`
    );
    const out = code(ws, componentPath, 'advanced');
    // Not the mutation default ({ mutate, isPending, … }): the object the hook returns
    expect(out).toContain('useForgotPassword: vi.fn(() => ({ sent: false, submit: vi.fn() })),');
    expect(out).not.toContain('isPending');
    expect(out).toContain(`it('calls submit from useForgotPassword when "Send link" is clicked', async () => {`);
  });

  it('generic hooks are typed at the call site; an unused result needs no return value', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/hooks/use-debounce.ts',
      `import { useEffect, useState } from 'react'
export function useDebounce<T>(value: T, delay = 300): T {
  const [v, setV] = useState(value)
  useEffect(() => { const t = setTimeout(() => setV(value), delay); return () => clearTimeout(t) }, [value, delay])
  return v
}`
    );
    write(ws, 'src/hooks/use-activity.ts', `export function useActivity(): void { window.addEventListener('click', () => {}) }`);
    const componentPath = write(
      ws,
      'src/search/search-box.tsx',
      `import { useDebounce } from '@/hooks/use-debounce'
import { useActivity } from '@/hooks/use-activity'
export function SearchBox({ query }: { query: string }) {
  const debounced = useDebounce(query)
  useActivity()
  return (
    <div>
      <h2>Search</h2>
      <p>{debounced}</p>
    </div>
  )
}`
    );
    const out = code(ws, componentPath, 'advanced');
    expect(out).toContain(`useDebounce: vi.fn(() => ("Test debounced")),`);
    expect(out).toContain('useActivity: vi.fn(),');
    expect(out).toContain('vi.mocked(useActivity).mockReset();');
  });

  it('refuses when no safe value can be built, and accepts a declared result', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/profile/use-profile-page.ts',
      `export const useProfilePage = (): { form: any; title: string } => ({ form: null, title: 'Profile' })`
    );
    const componentPath = write(
      ws,
      'src/profile/profile-page.tsx',
      `import { useProfilePage } from './use-profile-page'
export function ProfilePage() {
  const { form, title } = useProfilePage()
  return (
    <form onSubmit={form.onFinish}>
      <h1>{title}</h1>
    </form>
  )
}`
    );
    for (const mode of ['intermediate', 'advanced'] as const) {
      const res = generate(ws, componentPath, mode);
      expect(res.exitCode, mode).toBe(1);
      expect(res.output).toContain('"useProfilePage" is mocked in unit tests, but no safe value can be built for what it returns');
      // Advanced reads the hook's type; Intermediate reads its source (no type checker)
      expect(res.output).toContain(
        mode === 'advanced'
          ? 'the type of "form" in what useProfilePage returns is unknown, and the component reads its properties.'
          : 'the component reads properties of "form", which useProfilePage returns as null.'
      );
      expect(res.output).toContain('Declare its result in ruckus.json "fixtures" under "useProfilePage"');
    }

    const declared = createWorkspace({ fixtures: { useProfilePage: { form: { onFinish: null }, title: 'My profile' } } });
    write(declared, 'src/profile/use-profile-page.ts', fs.readFileSync(path.join(ws, 'src/profile/use-profile-page.ts'), 'utf-8'));
    const declaredPath = write(declared, 'src/profile/profile-page.tsx', fs.readFileSync(componentPath, 'utf-8'));
    expect(code(declared, declaredPath, 'advanced')).toContain(
      'useProfilePage: vi.fn(() => ({ form: { onFinish: null }, title: "My profile" })),'
    );
  });
});

describe('async flow dependencies', () => {
  it('mocks the function a flow calls, not a constant passed to it', () => {
    const ws = createWorkspace();
    write(ws, 'src/api/endpoints.ts', `export const ENDPOINTS = { PROFILE: '/profile' }`);
    write(ws, 'src/api/load.ts', `export const load = async (url: string) => ({ url })`);
    const componentPath = write(
      ws,
      'src/profile/profile-loader.tsx',
      `import { useEffect, useState } from 'react'
import { ENDPOINTS } from '../api/endpoints'
import { load } from '../api/load'
export function ProfileLoader() {
  const [url, setUrl] = useState('')
  useEffect(() => { (async () => { const r = await load(ENDPOINTS.PROFILE); setUrl(r.url) })() }, [])
  return <h2>Profile</h2>
}`
    );
    const out = code(ws, componentPath, 'advanced');
    expect(out).toContain(`vi.mock('../api/load', () => ({`);
    expect(out).not.toContain(`vi.mock('../api/endpoints'`);
  });
});
