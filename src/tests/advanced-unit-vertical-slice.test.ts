import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';
import { runInspectComponent } from '../cli/commands/inspect-component-command.js';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-advanced-unit-'));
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

const HERO = `interface HeroProps {
  title: string;
  description?: string;
  disabled?: boolean;
  onGetStarted: () => void;
}

export function Hero({ title, description, disabled, onGetStarted }: HeroProps) {
  return (
    <div>
      <h1>{title}</h1>
      {description && <p>{description}</p>}
      <button disabled={disabled} onClick={onGetStarted}>
        Get Started
      </button>
    </div>
  );
}`;

describe('Advanced Mode — unit vertical slice', () => {
  it('includes every Basic/Intermediate scenario for presentational components', () => {
    const ws = createWorkspace();
    const componentPath = write(ws, 'src/hero.tsx', HERO);

    const basic = runCreateTest({ componentPath, mode: 'basic', dryRun: true });
    const advanced = runCreateTest({ componentPath, mode: 'advanced', type: 'unit', dryRun: true });
    expect(basic.exitCode).toBe(0);
    expect(advanced.exitCode).toBe(0);

    const code = advanced.generatedCode!;
    expect(code).toContain(`it('renders title'`);
    expect(code).toContain(`it('renders description when provided'`);
    expect(code).toContain(`it('hides description when absent'`);
    expect(code).toContain(`it('calls onGetStarted when clicked'`);
    expect(code).toContain(`it('disables button when disabled is true'`);
    expect(code).not.toContain('without crashing');
  });

  it('adds ternary, list and object-prop scenarios from the shared core', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/task-list.tsx',
      `interface Task { id: string; title: string }
interface TaskListProps { tasks: Task[]; isArchived: boolean; owner: { name: string } }
export function TaskList({ tasks, isArchived, owner }: TaskListProps) {
  return (
    <section>
      <p>{owner.name}</p>
      {isArchived ? <span>Archived</span> : <span>Active</span>}
      <ul>{tasks.map((task) => <li key={task.id}>{task.title}</li>)}</ul>
    </section>
  );
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', dryRun: true });
    expect(res.exitCode).toBe(0);
    const code = res.generatedCode!;
    expect(code).toContain(`it('renders owner.name'`);
    expect(code).toContain(`it('renders truthy branch when isArchived is true'`);
    expect(code).toContain(`it('renders falsy branch when isArchived is false'`);
    expect(code).toContain(`it('renders items from tasks'`);
    expect(code).toContain(`expect(screen.getByText("Test title 2")).toBeInTheDocument();`);

    const model = runInspectComponent({ componentPath, mode: 'advanced' }).model!;
    expect(model.conditions).toHaveLength(1);
    expect(model.lists).toHaveLength(1);
  });

  it('isolates a connected login page: mocked hooks, controlled states, no providers', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/auth/auth.queries.ts',
      `import { useMutation } from '@tanstack/react-query'
import { loginWithCredentials } from './auth.api'
export const useLoginMutation = () => useMutation({ mutationFn: (c: unknown) => loginWithCredentials(c) })`
    );
    write(ws, 'src/auth/auth.api.ts', `export const loginWithCredentials = async (c: unknown) => c`);
    write(
      ws,
      'src/auth/auth-session.ts',
      `import { create } from 'zustand'
export const useAuthSession = create<{ login: () => void }>()(() => ({ login: () => {} }))`
    );
    const componentPath = write(
      ws,
      'src/auth/login-page.tsx',
      `import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useLoginMutation } from './auth.queries'
import { useAuthSession } from '@/auth/auth-session'

export function LoginPage() {
  const [email, setEmail] = useState('')
  const navigate = useNavigate()
  const loginMutation = useLoginMutation()
  const { login } = useAuthSession()
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    loginMutation.mutate({ email }, { onSuccess: () => { login(); navigate({ to: '/' }) } })
  }
  return (
    <form onSubmit={handleSubmit}>
      <h1>Sign In</h1>
      <label htmlFor="email">Email</label>
      <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      {loginMutation.error && <div>Failed to login.</div>}
      <button type="submit" disabled={loginMutation.isPending}>
        {loginMutation.isPending ? 'Signing in...' : 'Sign In'}
      </button>
    </form>
  )
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'unit', dryRun: true });
    expect(res.exitCode).toBe(0);
    expect(res.outputPath).toBe(path.join(path.dirname(componentPath), 'login-page.spec.tsx'));
    const code = res.generatedCode!;

    // Hooks are mocked at their import specifiers (alias kept as written)
    expect(code).toContain(`vi.mock('@tanstack/react-router', () => ({`);
    expect(code).toContain(`vi.mock('./auth.queries', () => ({`);
    expect(code).toContain(`vi.mock('@/auth/auth-session', () => ({`);
    expect(code).not.toContain('renderWithProviders');
    expect(code).not.toContain('QueryClientProvider');

    // Every test starts from the default hook state (overrides cannot leak between tests)
    expect(code).toContain('vi.mocked(useLoginMutation).mockReturnValue(({ mutate: vi.fn()');
    expect(code).toContain('vi.mocked(useNavigate).mockReturnValue((vi.fn()) as any);');

    // Controlled dependency outputs drive the UI
    expect(code).toContain(`it('renders Sign In heading'`);
    expect(code).toContain(`it('shows loading state while useLoginMutation is pending'`);
    expect(code).toContain('isPending: true');
    expect(code).toContain(`expect(screen.getByText("Signing in...")).toBeInTheDocument();`);
    expect(code).toContain(`expect(screen.getByText("Failed to login.")).toBeInTheDocument();`);
    expect(code).toContain(`await user.type(screen.getByLabelText("Email"), "user@example.com");`);
    expect(code).toContain(`await user.click(screen.getByRole('button', { name: "Sign In" }));`);
    expect(code).toContain('expect(mockMutate).toHaveBeenCalledTimes(1);');
  });

  it('generates the retry scenario: query error → Retry → refetch is called', () => {
    const ws = createWorkspace();
    write(ws, 'src/users.api.ts', `export const fetchUsers = async () => []`);
    const componentPath = write(
      ws,
      'src/user-list.tsx',
      `import { useQuery } from '@tanstack/react-query'
import { fetchUsers } from './users.api'
export function UserList() {
  const { isLoading, isError, refetch } = useQuery({ queryKey: ['users'], queryFn: fetchUsers })
  return (
    <div>
      {isLoading ? <p>Loading users...</p> : null}
      {isError && (
        <div>
          <p>Could not load users</p>
          <button onClick={() => refetch()}>Retry</button>
        </div>
      )}
    </div>
  )
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', dryRun: true });
    expect(res.exitCode).toBe(0);
    const code = res.generatedCode!;
    expect(code).toContain(`expect(screen.getByText("Loading users...")).toBeInTheDocument();`);
    expect(code).toContain(`expect(screen.getByText("Could not load users")).toBeInTheDocument();`);
    expect(code).toContain('refetch: mockRefetch');
    expect(code).toContain(`await user.click(screen.getByRole('button', { name: "Retry" }));`);
    expect(code).toContain('expect(mockRefetch).toHaveBeenCalledTimes(1);');
  });

  it('mocks service functions of async handlers and keeps unmocked exports of the same module real', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/settings/settings.service.ts',
      `export const saveSettings = async () => {}
export const formatTitle = (s: string) => s.toUpperCase()`
    );
    const componentPath = write(
      ws,
      'src/settings/settings-panel.tsx',
      `import { useState } from 'react'
import { saveSettings, formatTitle } from './settings.service'
export function SettingsPanel() {
  const [error, setError] = useState('')
  async function handleSave() {
    try { await saveSettings() } catch { setError('Save failed') }
  }
  return (
    <div>
      <h2>{formatTitle('settings')}</h2>
      <button onClick={handleSave}>Save</button>
      {error && <p>{error}</p>}
    </div>
  )
}`
    );

    const res = runCreateTest({ componentPath, mode: 'advanced', dryRun: true });
    expect(res.exitCode).toBe(0);
    const code = res.generatedCode!;
    expect(code).toContain(`vi.mock('./settings.service', async (importOriginal) => ({`);
    expect(code).toContain('  saveSettings: vi.fn(),');
    expect(code).not.toContain('formatTitle: vi.fn()');
    expect(code).toContain('vi.mocked(saveSettings).mockReset();');
    expect(code).toContain(`it('calls saveSettings and completes async flow'`);
    expect(code).toContain(`await user.click(screen.getByRole('button', { name: "Save" }));`);
  });

  it('never passes a made-up value for a complex prop, and rejects files without a component', () => {
    const ws = createWorkspace();
    // A type no sample can be built for (its package is not installed)
    const required = write(
      ws,
      'src/chart.tsx',
      `import type { ChartLegend } from 'chart-lib'
export function Chart({ legend }: { legend: ChartLegend }) {
  return <h3>Revenue</h3>
}`
    );
    const refused = runCreateTest({ componentPath: required, mode: 'advanced', dryRun: true });
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain('Prop "legend" is required, and no value of its type (ChartLegend) can be built');

    // Optional: left out of the render, so there is nothing to make up
    const optional = write(
      ws,
      'src/chart-optional.tsx',
      `import type { ChartLegend } from 'chart-lib'
export function Chart({ legend }: { legend?: ChartLegend }) {
  return <h3>Revenue</h3>
}`
    );
    const ok = runCreateTest({ componentPath: optional, mode: 'advanced', dryRun: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.output).not.toContain('UNSUPPORTED_PROP_ADVANCED');
    expect(ok.generatedCode).toContain('render(<Chart />)');
    expect(ok.generatedCode).toContain(`it('renders Revenue heading'`);

    const noComponent = write(ws, 'src/util.tsx', `const helper = () => 1`);
    const rejected = runCreateTest({ componentPath: noComponent, mode: 'advanced', dryRun: true });
    expect(rejected.exitCode).toBe(1);
    expect(rejected.output).toContain('No exported React functional component');
  });
});
