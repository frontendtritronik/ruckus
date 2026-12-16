import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';

/**
 * Regression tests for the Advanced scenarios that need data (supported-scope §5–6):
 * success and empty states, retry until data appears, mutation results, navigation,
 * dependent requests; data fixtures from TypeScript types and ruckus.json "fixtures";
 * and the refusal of compound UI parts that cannot render alone.
 */

const tempDirs: string[] = [];

function createWorkspace(config?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-data-scenarios-'));
  tempDirs.push(dir);
  write(
    dir,
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx', strict: true },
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

function generate(ws: string, componentPath: string, mode: 'basic' | 'intermediate' | 'advanced', type: 'unit' | 'integration' = 'unit') {
  return runCreateTest({ componentPath, mode, type, dryRun: true, configPath: path.join(ws, 'ruckus.json') });
}

function code(ws: string, componentPath: string, type: 'unit' | 'integration' = 'unit'): string {
  const res = generate(ws, componentPath, 'advanced', type);
  expect(res.exitCode, res.output).toBe(0);
  return res.generatedCode!;
}

function writeTaskList(ws: string): string {
  write(
    ws,
    'src/tasks/tasks.api.ts',
    `export interface Task { id: string; title: string; done: boolean }
export const getTasks = async (): Promise<Task[]> => []`
  );
  write(
    ws,
    'src/tasks/tasks.queries.ts',
    `import { useQuery } from '@tanstack/react-query'
import { getTasks } from './tasks.api'
export const useTasks = () => useQuery({ queryKey: ['tasks'], queryFn: getTasks })`
  );
  return write(
    ws,
    'src/tasks/task-list.tsx',
    `import { useTasks } from './tasks.queries'
export function TaskList() {
  const { data: tasks, isLoading, isError, refetch } = useTasks()
  if (isLoading) return <p>Loading tasks...</p>
  if (isError) {
    return (
      <div>
        <p>Could not load tasks</p>
        <button onClick={() => refetch()}>Retry</button>
      </div>
    )
  }
  return (
    <section>
      <h2>Your tasks</h2>
      {tasks && tasks.length === 0 && <p>No tasks yet</p>}
      <ul>
        {tasks?.map((task) => (
          <li key={task.id}><span>{task.title}</span></li>
        ))}
      </ul>
    </section>
  )
}`
  );
}

/** Login form whose mutation navigates on one branch of its result. */
function writeLogin(ws: string, transformed: boolean): string {
  write(
    ws,
    'src/auth/auth.api.ts',
    `export type LoginResponse = { status: 'MFA'; challenge: string } | { status: 'OK'; token: string }
export const login = async (c: { email: string; password: string }): Promise<LoginResponse> => ({ status: 'OK', token: c.email })
export const toModel = (r: LoginResponse) => ({ ok: r.status === 'OK' })`
  );
  write(
    ws,
    'src/auth/auth.queries.ts',
    `import { useMutation } from '@tanstack/react-query'
import { login, toModel } from './auth.api'
export const useLogin = () =>
  useMutation({ mutationFn: ${transformed ? 'async (c: { email: string; password: string }) => toModel(await login(c))' : '(c: { email: string; password: string }) => login(c)'} })`
  );
  return write(
    ws,
    'src/auth/login-form.tsx',
    `import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useLogin } from './auth.queries'
export function LoginForm() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const navigate = useNavigate()
  const loginMutation = useLogin()
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    loginMutation.mutate(
      { email, password },
      {
        onSuccess: (data) => {
          if (${transformed ? 'data.ok' : "data.status === 'OK'"}) navigate({ to: '/dashboard' })
        },
      }
    )
  }
  return (
    <form onSubmit={handleSubmit}>
      <h1>Welcome back</h1>
      <label htmlFor="email">Email</label>
      <input id="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      <label htmlFor="password">Password</label>
      <input id="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <button type="submit">Sign in</button>
    </form>
  )
}`
  );
}

describe('success and empty states', () => {
  it('unit: renders fixture data and the empty state, with type-built defaults', () => {
    const ws = createWorkspace();
    const out = code(ws, writeTaskList(ws));
    // The default mock returns a type-correct sample instead of []
    expect(out).toContain('useTasks: vi.fn(() => ({ data: [{ id: "id-1", title: "Test title", done: true }], isLoading: false');
    expect(out).toContain(`it('renders the data useTasks returns', () => {`);
    expect(out).toContain(`expect(screen.getByRole('heading', { name: "Your tasks" })).toBeInTheDocument();`);
    expect(out).toContain(`expect(screen.getAllByText("Test title")[0]).toBeInTheDocument();`);
    expect(out).toContain(`it('renders the empty state when useTasks returns no items', () => {`);
    expect(out).toContain('vi.mocked(useTasks).mockReturnValue({ data: [], isLoading: false');
    expect(out).toContain(`expect(screen.getByText("No tasks yet")).toBeInTheDocument();`);
  });

  it('integration: the request resolves with a fixture; empty list; retry until data appears', () => {
    const ws = createWorkspace();
    const out = code(ws, writeTaskList(ws), 'integration');
    expect(out).toContain(`it('shows the data once getTasks resolves', async () => {`);
    expect(out).toContain('vi.mocked(getTasks).mockResolvedValue([{ id: "id-1", title: "Test title", done: true }]);');
    expect(out).toContain(`expect((await screen.findAllByText("Test title"))[0]).toBeInTheDocument();`);
    expect(out).toContain(`it('shows the empty state when getTasks returns no items', async () => {`);
    expect(out).toContain('vi.mocked(getTasks).mockResolvedValue([]);');
    expect(out).toContain(`it('shows the data after "Retry" is clicked when getTasks failed', async () => {`);
    expect(out).toMatch(/mockResolvedValue\(\[\{ id: "id-1".*\n\s+vi\.mocked\(getTasks\)\.mockRejectedValueOnce/);
    expect(out).not.toContain('success state: needs');
  });

  it('declared fixtures replace type-built ones; an invalid section stops generation', () => {
    const ws = createWorkspace({ fixtures: { getTasks: [{ id: 't1', title: 'Write docs', done: false }] } });
    const out = code(ws, writeTaskList(ws), 'integration');
    expect(out).toContain('vi.mocked(getTasks).mockResolvedValue([{ id: "t1", title: "Write docs", done: false }]);');
    expect(out).toContain(`expect((await screen.findAllByText("Write docs"))[0]).toBeInTheDocument();`);
    // The hook returns the response unchanged, so unit tests use the same fixture
    expect(code(ws, path.join(ws, 'src/tasks/task-list.tsx'))).toContain('data: [{ id: "t1", title: "Write docs", done: false }]');

    const bad = createWorkspace({ fixtures: ['not', 'an', 'object'] });
    const res = generate(bad, writeTaskList(bad), 'advanced', 'integration');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('Invalid "fixtures"');
  });

  it('a mutation result shown on screen is checked after submit', () => {
    const ws = createWorkspace();
    write(ws, 'src/notes/notes.api.ts', 'export const saveNote = async (text: string) => ({ id: "n1", text })');
    write(
      ws,
      'src/notes/notes.queries.ts',
      `import { useMutation } from '@tanstack/react-query'
import { saveNote } from './notes.api'
export const useSaveNote = () => useMutation({ mutationFn: (text: string) => saveNote(text) })`
    );
    const componentPath = write(
      ws,
      'src/notes/note-form.tsx',
      `import { useState } from 'react'
import { useSaveNote } from './notes.queries'
export function NoteForm() {
  const [text, setText] = useState('')
  const save = useSaveNote()
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(text) }}>
      <h2>New note</h2>
      <label htmlFor="text">Note</label>
      <input id="text" value={text} onChange={(e) => setText(e.target.value)} />
      <button type="submit">Save</button>
      {save.isSuccess && <p>Note saved</p>}
    </form>
  )
}`
    );
    const unit = code(ws, componentPath);
    expect(unit).toContain(`it('shows the result when useSaveNote succeeds', () => {`);
    expect(unit).toContain(`isSuccess: true, status: 'success', data: { id: "id-1", text: "Test text" } } as any`);
    expect(unit).toContain(`expect(screen.getByText("Note saved")).toBeInTheDocument();`);
    const integration = code(ws, componentPath, 'integration');
    expect(integration).toContain(`it('shows the result when saveNote succeeds', async () => {`);
    expect(integration).toContain(`expect(await screen.findByText("Note saved")).toBeInTheDocument();`);
  });
});

describe('navigation', () => {
  it('unit: onSuccess receives a fixture on the branch that navigates', () => {
    const ws = createWorkspace();
    const out = code(ws, writeLogin(ws, false));
    expect(out).toContain(`it('navigates to /dashboard after useLogin succeeds', async () => {`);
    expect(out).toContain('vi.mocked(useNavigate).mockReturnValue(mockNavigate);');
    // The union member with status 'OK' is chosen, not the first one ('MFA')
    expect(out).toContain('options?.onSuccess?.({ status: "OK", token: "test-token" }, variables, undefined)');
    expect(out).toContain('await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith({ to: "/dashboard" }));');
  });

  it('integration: the real router ends on the target path', () => {
    const ws = createWorkspace();
    const out = code(ws, writeLogin(ws, false), 'integration');
    expect(out).toContain('vi.mocked(login).mockResolvedValue({ status: "OK", token: "test-token" });');
    expect(out).toContain('const { router } = await renderWithProviders(<LoginForm />);');
    expect(out).toContain(`await waitFor(() => expect(router.state.location.pathname).toBe("/dashboard"));`);
  });

  it('integration: a transformed response needs a declared fixture', () => {
    const ws = createWorkspace();
    const out = code(ws, writeLogin(ws, true), 'integration');
    expect(out).toContain('// - navigates to /dashboard after useLogin succeeds: needs a response that leads to it: the result of login passes through toModel');
    expect(out).not.toContain('router.state.location');

    const declared = createWorkspace({ fixtures: { login: { status: 'OK', token: 'abc' } } });
    const withFixture = code(declared, writeLogin(declared, true), 'integration');
    expect(withFixture).toContain('vi.mocked(login).mockResolvedValue({ status: "OK", token: "abc" });');
    expect(withFixture).toContain(`await waitFor(() => expect(router.state.location.pathname).toBe("/dashboard"));`);
  });
});

describe('dependent requests', () => {
  function writeDashboard(ws: string): string {
    write(
      ws,
      'src/dash/dash.api.ts',
      `export const getProfile = async () => ({ name: 'Ada' })
export const getStats = async () => ({ count: 3 })`
    );
    write(
      ws,
      'src/dash/dash.queries.ts',
      `import { useQuery } from '@tanstack/react-query'
import { getProfile, getStats } from './dash.api'
export const useProfile = () => useQuery({ queryKey: ['profile'], queryFn: getProfile })
export const useStats = (o?: { enabled?: boolean }) => useQuery({ queryKey: ['stats'], queryFn: getStats, enabled: o?.enabled })`
    );
    return write(
      ws,
      'src/dash/dashboard.tsx',
      `import { useProfile, useStats } from './dash.queries'
export function Dashboard() {
  const { data: profile } = useProfile()
  const { data: stats } = useStats({ enabled: !!profile })
  return (
    <main>
      <h1>Dashboard</h1>
      {stats && <p>{stats.count}</p>}
    </main>
  )
}`
    );
  }

  it('unit: the dependent hook is disabled until the first one has data', () => {
    const ws = createWorkspace();
    const out = code(ws, writeDashboard(ws));
    expect(out).toContain(`it('does not enable useStats while useProfile is loading', () => {`);
    expect(out).toContain('expect(useStats).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));');
    expect(out).toContain(`it('enables useStats once useProfile has data', () => {`);
    expect(out).toContain('expect(useStats).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));');
  });

  it('integration: the second request waits for the first', () => {
    const ws = createWorkspace();
    const out = code(ws, writeDashboard(ws), 'integration');
    expect(out).toContain(`it('does not request getStats while getProfile is pending', async () => {`);
    expect(out).toContain('expect(getStats).not.toHaveBeenCalled();');
    expect(out).toContain(`it('requests getStats after getProfile resolves', async () => {`);
    expect(out).toContain('vi.mocked(getProfile).mockResolvedValue({ name: "Test name" });');
    expect(out).toContain('await waitFor(() => expect(getStats).toHaveBeenCalledTimes(1));');
  });
});

describe('compound UI parts', () => {
  it('refuses a part that only renders inside its parent, in every mode', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/ui/select.tsx',
      `import { Select as SelectPrimitive } from '@base-ui/react/select'
const Select = SelectPrimitive.Root
function SelectPortal({ children }: { children: React.ReactNode }) {
  return <SelectPrimitive.Portal>{children}</SelectPrimitive.Portal>
}
export function SelectContent({ children }: { children: React.ReactNode }) {
  return <SelectPortal><SelectPrimitive.Popup>{children}</SelectPrimitive.Popup></SelectPortal>
}
export { Select }`
    );
    for (const mode of ['basic', 'intermediate', 'advanced'] as const) {
      const res = generate(ws, componentPath, mode);
      expect(res.exitCode, mode).toBe(1);
      expect(res.output).toContain('SelectContent renders <SelectPrimitive.Portal>, a part of the SelectPrimitive compound component');
    }
  });
});
