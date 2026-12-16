import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-advanced-int-'));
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

/** Login page shaped like project-starter-kit: local mutation hook + Zustand session + TanStack Router. */
function writeLoginFeature(ws: string): string {
  write(
    ws,
    'src/auth/auth.api.ts',
    `export const loginWithCredentials = async (c: { email: string; password: string }) => ({ token: 't', email: c.email })
export const toLoginResult = (r: unknown) => r`
  );
  write(
    ws,
    'src/auth/auth.queries.ts',
    `import { useMutation } from '@tanstack/react-query'
import { loginWithCredentials, toLoginResult } from './auth.api'
export const useLoginMutation = () =>
  useMutation({
    mutationFn: async (c: { email: string; password: string }) => {
      const response = await loginWithCredentials(c)
      return toLoginResult(response)
    },
  })`
  );
  write(
    ws,
    'src/auth/auth-session.ts',
    `import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
const createAuthSession = () => createStore<{ status: string; login: () => void }>()((set) => ({
  status: 'unauthenticated',
  login: () => set({ status: 'authenticated' }),
}))
export const authSessionStore = createAuthSession()
export function useAuthSession() {
  return useStore(authSessionStore)
}`
  );
  return write(
    ws,
    'src/auth/login-page.tsx',
    `import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useLoginMutation } from './auth.queries'
import { useAuthSession } from '@/auth/auth-session'

export function LoginPage() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const navigate = useNavigate()
  const loginMutation = useLoginMutation()
  const { login } = useAuthSession()

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    loginMutation.mutate({ email, password }, { onSuccess: () => { login(); navigate({ to: '/' }) } })
  }

  return (
    <div>
      <h1>Sign In</h1>
      <form onSubmit={handleSubmit}>
        <label htmlFor="email">Email</label>
        <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <label htmlFor="password">Password</label>
        <input id="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {loginMutation.error && <div>Failed to login.</div>}
        <button type="submit" disabled={loginMutation.isPending}>
          {loginMutation.isPending ? 'Signing in...' : 'Sign In'}
        </button>
      </form>
    </div>
  )
}`
  );
}

describe('Advanced Mode — integration vertical slice', () => {
  it('keeps providers real and mocks only the network boundary behind a custom mutation hook', () => {
    const ws = createWorkspace();
    const componentPath = writeLoginFeature(ws);

    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'integration' });
    expect(res.exitCode).toBe(0);
    expect(res.outputPath).toBe(path.join(path.dirname(componentPath), 'login-page.integration.spec.tsx'));

    const code = res.generatedCode!;
    // Providers are real: their packages must never be replaced by vi.mock
    expect(code).not.toContain(`vi.mock('@tanstack/react-query'`);
    expect(code).not.toContain(`vi.mock('@tanstack/react-router'`);
    expect(code).not.toContain(`vi.mock('./auth.queries'`);
    expect(code).toContain('<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>');
    expect(code).toContain('await router.load();');

    // Only the request function is mocked, keeping the rest of the module real
    expect(code).toContain(`vi.mock('./auth.api', async (importOriginal) => ({`);
    expect(code).toContain(`...(await importOriginal<typeof import('./auth.api')>()),`);
    expect(code).toContain('  loginWithCredentials: vi.fn(),');
    expect(code).not.toContain('toLoginResult: vi.fn()');

    // Real Zustand store (resolved through the @/ alias) is reset between tests
    expect(code).toContain(`import { authSessionStore } from './auth-session';`);
    expect(code).toContain('authSessionStore.setState(authSessionStore.getInitialState(), true);');

    // Scenarios are driven through real hooks
    expect(code).toContain(`it('calls loginWithCredentials when the form is submitted'`);
    expect(code).toContain('await waitFor(() => expect(loginWithCredentials).toHaveBeenCalledTimes(1));');
    expect(code).toContain(`expect(await screen.findByText("Signing in...")).toBeInTheDocument();`);
    expect(code).toContain('vi.mocked(loginWithCredentials).mockRejectedValue(');
    expect(code).toContain(`expect(await screen.findByText("Failed to login.")).toBeInTheDocument();`);

    // Each module is imported once
    expect(code.match(/from '@tanstack\/react-router'/g)).toHaveLength(1);
    expect(code).toContain(`import type { ReactElement } from 'react';`);

    // Not-generated scenarios are reported, not silently dropped
    expect(res.output).toContain('Skipped scenarios:');
    expect(code).toContain('// Not generated');
    expect(fs.existsSync(res.outputPath!)).toBe(true);
  });

  it('handles direct useQuery with destructured state, alias imports, and a retry button', () => {
    const ws = createWorkspace();
    write(ws, 'src/api/users.api.ts', `export const fetchUsers = async () => [] as { id: string; name: string }[]`);
    const componentPath = write(
      ws,
      'src/users/user-list.tsx',
      `import { useQuery } from '@tanstack/react-query'
import { fetchUsers } from '@/api/users.api'

export function UserList() {
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ['users'], queryFn: fetchUsers })
  return (
    <section>
      {isLoading ? <p>Loading users...</p> : null}
      {isError && (
        <div>
          <p>Could not load users</p>
          <button onClick={() => refetch()}>Retry</button>
        </div>
      )}
      <ul>{data?.map((u) => <li key={u.id}>{u.name}</li>)}</ul>
    </section>
  )
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'integration', dryRun: true });
    expect(res.exitCode).toBe(0);
    const code = res.generatedCode!;

    expect(code).toContain(`vi.mock('../api/users.api', async (importOriginal) => ({`);
    expect(code).toContain(`expect(await screen.findByText("Loading users...")).toBeInTheDocument();`);
    // The error message is the paragraph, never the Retry button label
    expect(code).toContain(`expect(await screen.findByText("Could not load users")).toBeInTheDocument();`);
    expect(code).not.toContain(`findByText("Retry")`);
    // Retry: first request fails, clicking Retry requests again
    expect(code).toContain('vi.mocked(fetchUsers).mockRejectedValueOnce(');
    expect(code).toContain(`await screen.findByText("Could not load users");`);
    expect(code).toContain(`await user.click(screen.getByRole('button', { name: "Retry" }));`);
    expect(code).toContain('await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(2));');
    expect(fs.existsSync(res.outputPath!)).toBe(false);
  });

  it('renders react-router-dom components inside a real MemoryRouter', () => {
    const ws = createWorkspace();
    write(ws, 'src/api/items.api.ts', `export const fetchItems = async () => []`);
    const componentPath = write(
      ws,
      'src/items/item-list.tsx',
      `import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { fetchItems } from '../api/items.api'

export function ItemList() {
  const navigate = useNavigate()
  const items = useQuery({ queryKey: ['items'], queryFn: () => fetchItems() })
  return (
    <div>
      <h1>Items</h1>
      {items.isError && <p>Failed to load items</p>}
      <button onClick={() => navigate('/new')}>New</button>
    </div>
  )
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'integration', dryRun: true });
    expect(res.exitCode).toBe(0);
    const code = res.generatedCode!;
    expect(code).toContain(`import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';`);
    // navigate('/new') is asserted: other paths render a probe that prints the pathname
    expect(code).toContain(
      '<MemoryRouter initialEntries={["/"]}><Routes><Route path="/" element={ui} /><Route path="*" element={<LocationProbe />} /></Routes></MemoryRouter>'
    );
    expect(code).toContain(`it('navigates to /new when "New" is clicked', async () => {`);
    expect(code).toContain(String.raw`expect(await screen.findByTestId('ruckus-location')).toHaveTextContent(/^\/new$/);`);
    expect(code).not.toContain(`vi.mock('react-router-dom'`);
    expect(code).toContain(`vi.mock('../api/items.api', async (importOriginal) => ({`);
  });

  it('rejects integration when a hook needs a Context provider it cannot determine', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/theme/use-theme-context.ts',
      `import { createContext, useContext } from 'react'
const ThemeContext = createContext<{ mode: string } | null>(null)
export const useThemeContext = () => useContext(ThemeContext)`
    );
    const componentPath = write(
      ws,
      'src/theme/theme-badge.tsx',
      `import { useThemeContext } from './use-theme-context'
export function ThemeBadge() {
  const theme = useThemeContext()
  return <h2>Theme</h2>
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'integration' });
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('Advanced mode (--type integration)');
    expect(res.output).toContain('useThemeContext');
    expect(fs.existsSync(path.join(path.dirname(componentPath), 'theme-badge.integration.spec.tsx'))).toBe(false);
  });

  it('rejects integration when the request is not an exported, mockable function', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/stats/stats-panel.tsx',
      `import { useQuery } from '@tanstack/react-query'
export function StatsPanel() {
  const stats = useQuery({ queryKey: ['stats'], queryFn: async () => { const r = await fetch('/api/stats'); return r.json() } })
  return <div>{stats.isError && <p>Stats unavailable</p>}</div>
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'integration', dryRun: true });
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('Cannot find the network boundary of "useQuery"');
  });

  it('keeps unit mode isolated: hooks are mocked and the default output stays .spec.tsx', () => {
    const ws = createWorkspace();
    const componentPath = writeLoginFeature(ws);

    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'unit', dryRun: true });
    expect(res.exitCode).toBe(0);
    expect(res.outputPath).toBe(path.join(path.dirname(componentPath), 'login-page.spec.tsx'));
    expect(res.generatedCode).toContain(`vi.mock('./auth.queries', () => ({`);
    expect(res.generatedCode).not.toContain('renderWithProviders');
  });
});
