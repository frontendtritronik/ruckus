import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';
import { evaluateCondition, UNKNOWN } from '../scenarios/visibility.js';

/**
 * Regression tests for what a generated test actually renders: asset imports, early-return
 * guards, and hooks used by child components (starter-kit App, profile-page, two-factor-toggle).
 */

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-render-coverage-'));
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

const generate = (componentPath: string, mode: 'intermediate' | 'advanced', type: 'unit' | 'integration' = 'unit') => {
  const res = runCreateTest({
    componentPath,
    mode,
    type,
    dryRun: true,
    configPath: path.join(path.dirname(componentPath), 'no-ruckus.json'),
  });
  expect(res.exitCode, res.output).toBe(0);
  return { code: res.generatedCode!, output: res.output };
};

/** Profile feature shaped like project-starter-kit: page → toggle → modal, all hooks in one module. */
function writeProfileFeature(ws: string): string {
  write(
    ws,
    'src/auth/auth.api.ts',
    `export const getProfile = async () => ({ name: 'Ada', email: 'ada@example.com' })
export const getTwoFactorStatus = async () => ({ isEnabled: false })
export const setupTwoFactor = async () => ({ secret: 's' })`
  );
  write(
    ws,
    'src/auth/auth.queries.ts',
    `import { useMutation, useQuery } from '@tanstack/react-query'
import { getProfile, getTwoFactorStatus, setupTwoFactor } from './auth.api'
export const profileKeys = { all: ['profile'] as const }
export const useAuthProfile = () => useQuery({ queryKey: profileKeys.all, queryFn: getProfile })
export const useTwoFactorStatusQuery = () => useQuery({ queryKey: ['2fa'], queryFn: getTwoFactorStatus })
export const useSetupTwoFactorMutation = () => useMutation({ mutationFn: () => setupTwoFactor() })`
  );
  write(
    ws,
    'src/auth/setup-modal.tsx',
    `import { useSetupTwoFactorMutation } from './auth.queries'
export function SetupModal({ open }: { open: boolean }) {
  const setup = useSetupTwoFactorMutation()
  if (!open) return null
  return <button onClick={() => setup.mutate()}>Start setup</button>
}`
  );
  write(
    ws,
    'src/auth/two-factor-toggle.tsx',
    `import { useTwoFactorStatusQuery, profileKeys } from './auth.queries'
import { SetupModal } from './setup-modal'
export function TwoFactorToggle() {
  const { data: config, isLoading, isError } = useTwoFactorStatusQuery()
  if (isLoading) return <div role="status" />
  if (isError || !config) {
    return (
      <div role="alert">
        Unable to load settings. Please refresh or try
        again later.
      </div>
    )
  }
  return <section><span>{String(profileKeys.all)}</span><SetupModal open={false} /></section>
}`
  );
  return write(
    ws,
    'src/pages/profile-page.tsx',
    `import { TwoFactorToggle } from '../auth/two-factor-toggle'
import { useAuthProfile } from '../auth/auth.queries'
export function ProfilePage() {
  const { data: profile, isLoading, error } = useAuthProfile()
  if (isLoading) {
    return (
      <div>
        <p>Loading profile...</p>
      </div>
    )
  }
  if (error) {
    return <p>Error loading profile. Please try again later.</p>
  }
  if (!profile) return null
  return (
    <div>
      <h3>Security Settings</h3>
      <TwoFactorToggle />
    </div>
  )
}`
  );
}

describe('asset and default imports (Intermediate)', () => {
  it('keeps images and styles real and mocks a default import as `default`', () => {
    const ws = createWorkspace();
    write(ws, 'src/assets/hero.png', 'png');
    write(ws, 'src/app.css', '');
    write(ws, 'src/api.ts', 'export default async function save() {}\nexport const ping = () => 1');
    const componentPath = write(
      ws,
      'src/app.tsx',
      `import { useState } from 'react'
import heroImg from './assets/hero.png'
import './app.css'
import save, { ping } from './api'
export default function App() {
  const [count, setCount] = useState(0)
  return (
    <div>
      <img src={heroImg} alt="" />
      <h1>Get started</h1>
      <button onClick={() => { setCount(count + 1); ping(); save() }}>Count</button>
    </div>
  )
}`
    );
    const { code } = generate(componentPath, 'intermediate');
    expect(code).not.toContain('hero.png');
    expect(code).not.toContain('app.css');
    expect(code).toContain(`import save, { ping } from './api';`);
    expect(code).toContain(`vi.mock('./api', () => ({`);
    expect(code).toContain('  ping: vi.fn(),');
    expect(code).toContain('  default: vi.fn(),');
    expect(code).not.toContain('  save: vi.fn(),');
  });
});

describe('early-return guards', () => {
  it('evaluates guard conditions with known, unknown and compared values', () => {
    const env = { isLoading: false, error: null, profile: [], status: 'idle', mfaPending: null };
    expect(evaluateCondition('!(isLoading) && !(error) && !(!profile)', env)).toBe(true);
    expect(evaluateCondition("!(status === 'mfa_challenge' && mfaPending)", env)).toBe(true);
    expect(evaluateCondition('!(somethingElse)', env)).toBe(UNKNOWN);
    // unknown && false is still false
    expect(evaluateCondition('somethingElse && mfaPending', env)).toBe(null);
    expect(evaluateCondition('each of items', env)).toBe(UNKNOWN);
  });

  it('unit: guard text becomes loading/error scenarios and content after the guards is on screen', () => {
    const ws = createWorkspace();
    const { code } = generate(writeProfileFeature(ws), 'advanced');
    expect(code).toContain(`it('renders Security Settings heading', () => {`);
    expect(code).toContain(`it('renders loading state for useAuthProfile', () => {`);
    expect(code).toContain('expect(screen.getByText("Loading profile...")).toBeInTheDocument();');
    expect(code).toContain('expect(screen.getByText("Error loading profile. Please try again later.")).toBeInTheDocument();');
  });

  it('integration: content behind a pending query appears once the request resolves', () => {
    const ws = createWorkspace();
    const { code } = generate(writeProfileFeature(ws), 'advanced', 'integration');
    // Not on screen while pending, so no baseline heading test; it appears when getProfile
    // resolves with a fixture built from its return type (and is no longer listed as skipped)
    expect(code).not.toContain('renders Security Settings heading with real providers');
    expect(code).not.toContain('// - renders Security Settings heading');
    expect(code).toContain(`it('shows the data once getProfile resolves', async () => {`);
    expect(code).toContain(`vi.mocked(getProfile).mockResolvedValue({ name: "Test name", email: "test@example.com" });`);
    expect(code).toContain(`expect(await screen.findByRole('heading', { name: "Security Settings" })).toBeInTheDocument();`);
    expect(code).toContain('expect(await screen.findByText("Loading profile...")).toBeInTheDocument();');
    expect(code).toContain('expect(await screen.findByText("Error loading profile. Please try again later.")).toBeInTheDocument();');
  });

  it('integration: a guard on store state uses the store\'s literal initial state', () => {
    const ws = createWorkspace();
    write(ws, 'src/auth/auth.api.ts', 'export const login = async (c: { email: string; password: string }) => c');
    write(
      ws,
      'src/auth/auth.queries.ts',
      `import { useMutation } from '@tanstack/react-query'
import { login } from './auth.api'
export const useLoginMutation = () => useMutation({ mutationFn: (c: { email: string; password: string }) => login(c) })`
    );
    write(
      ws,
      'src/auth/session.ts',
      `import { create } from 'zustand'
export const sessionStore = create<{ status: string; mfaPending: null | { token: string } }>()(() => ({
  status: 'unauthenticated',
  mfaPending: null,
}))
export const useSession = () => sessionStore()`
    );
    const componentPath = write(
      ws,
      'src/auth/login.tsx',
      `import { useState } from 'react'
import { useLoginMutation } from './auth.queries'
import { useSession } from './session'
export function Login() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const loginMutation = useLoginMutation()
  const { status, mfaPending } = useSession()
  if (status === 'mfa_challenge' && mfaPending) return <p>Enter your code</p>
  return (
    <form onSubmit={(e) => { e.preventDefault(); loginMutation.mutate({ email, password }) }}>
      <h1>Sign in</h1>
      <label htmlFor="email">Email</label>
      <input id="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      <label htmlFor="password">Password</label>
      <input id="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <button type="submit">Sign In</button>
    </form>
  )
}`
    );
    const { code } = generate(componentPath, 'advanced', 'integration');
    expect(code).toContain('renders Sign in heading with real providers');
    expect(code).toContain(`await user.click(screen.getByRole('button', { name: "Sign In" }));`);
  });
});

describe('hooks used by child components', () => {
  it('unit: mocks every hook the rendered children use, in the same partial vi.mock', () => {
    const ws = createWorkspace();
    const { code } = generate(writeProfileFeature(ws), 'advanced');
    // profileKeys (a non-hook the child imports) stays real
    expect(code).toContain(`vi.mock('../auth/auth.queries', async (importOriginal) => ({`);
    expect(code).toContain('  useAuthProfile: vi.fn(');
    expect(code).toContain('  useTwoFactorStatusQuery: vi.fn(() => ({ data: [], isLoading: false');
    expect(code).toContain('  useSetupTwoFactorMutation: vi.fn(() => ({ mutate: vi.fn()');
    // children's mocks are defaults only: not imported, not re-applied per test
    expect(code).toContain(`import { useAuthProfile } from '../auth/auth.queries';`);
    expect(code).not.toContain('vi.mocked(useTwoFactorStatusQuery)');
    expect(code.match(/vi\.mock\(/g)).toHaveLength(1);
  });

  it('unit: a module only a child uses is mocked by its path from the test file', () => {
    const ws = createWorkspace();
    write(ws, 'src/flags/flags.store.ts', `import { create } from 'zustand'\nexport const useFlags = create(() => ({ beta: false }))`);
    write(
      ws,
      'src/widgets/beta-badge.tsx',
      `import { useFlags } from '@/flags/flags.store'\nexport function BetaBadge() { const { beta } = useFlags(); return beta ? <span>Beta</span> : null }`
    );
    const componentPath = write(
      ws,
      'src/pages/home.tsx',
      `import { BetaBadge } from '../widgets/beta-badge'\nexport function Home() { return <main><h1>Home</h1><BetaBadge /></main> }`
    );
    const { code } = generate(componentPath, 'advanced');
    // Partial: barrels and other files may import the module's other exports
    expect(code).toContain(`vi.mock('../flags/flags.store', async (importOriginal) => ({`);
    expect(code).toContain('  useFlags: vi.fn(() => ({ beta: vi.fn() })),');
  });

  it('integration: children\'s requests are mocked at the network boundary and stay pending', () => {
    const ws = createWorkspace();
    const { code } = generate(writeProfileFeature(ws), 'advanced', 'integration');
    expect(code).toContain('  getTwoFactorStatus: vi.fn(),');
    expect(code).toContain('  setupTwoFactor: vi.fn(),');
    expect(code).toContain('vi.mocked(getTwoFactorStatus).mockReturnValue(new Promise(() => {}));');
    expect(code).not.toContain(`vi.mock('../auth/auth.queries'`);
  });

  it('integration: warns when a child reads a React Context it cannot see a provider for', () => {
    const ws = createWorkspace();
    write(ws, 'src/api.ts', 'export const getItems = async () => []');
    write(
      ws,
      'src/theme.tsx',
      `import { createContext, useContext } from 'react'\nconst ThemeContext = createContext('light')\nexport const useTheme = () => useContext(ThemeContext)`
    );
    write(
      ws,
      'src/theme-label.tsx',
      `import { useTheme } from './theme'\nexport function ThemeLabel() { const theme = useTheme(); return <span>{theme}</span> }`
    );
    const componentPath = write(
      ws,
      'src/items.tsx',
      `import { useQuery } from '@tanstack/react-query'
import { getItems } from './api'
import { ThemeLabel } from './theme-label'
export function Items() {
  const { isLoading } = useQuery({ queryKey: ['items'], queryFn: getItems })
  return <div><h2>Items</h2>{isLoading && <p>Loading items...</p>}<ThemeLabel /></div>
}`
    );
    const { output } = generate(componentPath, 'advanced', 'integration');
    expect(output).toContain('[INTEGRATION_CHILD_DEPENDENCY] "useTheme" in theme-label.tsx reads a React Context');
  });
});
