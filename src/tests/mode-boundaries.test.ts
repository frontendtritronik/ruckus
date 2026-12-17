import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';

/**
 * What each mode may read (fe-toolkit decision, §5): Basic parses the component file only;
 * Intermediate matches patterns in the syntax tree and follows relative imports by file
 * name; only Advanced uses the type checker and resolves tsconfig path aliases. And every
 * scenario that is detected but not generated is reported with a reason.
 */

const tempDirs: string[] = [];
type Mode = 'basic' | 'intermediate' | 'advanced';

function createWorkspace(fixtures?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-boundaries-'));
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
  // Bare specifiers that package.json does not declare are project aliases
  write(dir, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '19.0.0', 'radix-ui': '1.0.0' } }));
  if (fixtures) write(dir, 'ruckus.json', JSON.stringify({ fixtures }));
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

function generate(ws: string, componentPath: string, mode: Mode) {
  return runCreateTest({ componentPath, mode, type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
}

function code(ws: string, componentPath: string, mode: Mode): string {
  const res = generate(ws, componentPath, mode);
  expect(res.exitCode, res.output).toBe(0);
  return res.generatedCode!;
}

describe('props types', () => {
  it('Basic reads only the component file: local extends works, an imported props type is refused', () => {
    const ws = createWorkspace();
    const local = write(
      ws,
      'src/local-card.tsx',
      `interface Base { title: string }
interface CardProps extends Base { subtitle: string }
export function LocalCard({ title, subtitle }: CardProps) { return <div><h1>{title}</h1><p>{subtitle}</p></div> }`
    );
    expect(code(ws, local, 'basic')).toContain('title={"Test title"}');

    write(ws, 'src/types.ts', `export interface CardProps { title: string }`);
    const imported = write(
      ws,
      'src/card.tsx',
      `import type { CardProps } from './types'
export function Card({ title }: CardProps) { return <h1>{title}</h1> }`
    );
    const res = generate(ws, imported, 'basic');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('Unable to statically resolve prop type "CardProps" in Basic mode.');
  });

  it('Intermediate follows a relative import but not a path alias; Advanced follows both', () => {
    const ws = createWorkspace();
    write(ws, 'src/types.ts', `export interface CardProps { title: string }`);
    const relative = write(
      ws,
      'src/card.tsx',
      `import type { CardProps } from './types'
export function Card({ title }: CardProps) { return <h1>{title}</h1> }`
    );
    expect(code(ws, relative, 'intermediate')).toContain(`it('renders title'`);

    const aliased = write(
      ws,
      'src/alias-card.tsx',
      `import type { CardProps } from '@/types'
export function AliasCard({ title }: CardProps) { return <h1>{title}</h1> }`
    );
    const res = generate(ws, aliased, 'intermediate');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('Props type "CardProps" is imported from "@/types", a path alias Intermediate does not resolve.');
    expect(code(ws, aliased, 'advanced')).toContain(`it('renders title'`);
  });
});

describe('Intermediate page hooks: read from the hook source, not its type', () => {
  const HOOK = `import { useState } from 'react'
import { useGo } from '@/hooks/use-router'
import { useTheme } from './theme'
export const useExpiredLink = () => {
  const navigate = useGo()
  const { theme } = useTheme()
  const [loading, setLoading] = useState(false)
  const [open] = useState(true)
  const handleResend = async () => { setLoading(true) }
  const goToLogin = () => navigate({ to: '/login' })
  return { theme, loading, open, handleResend, goToLogin }
}`;

  function pageWorkspace(componentBody: string, fixtures?: Record<string, unknown>) {
    const ws = createWorkspace(fixtures);
    write(ws, 'src/page/use-expired-link.ts', HOOK);
    write(ws, 'src/page/hooks.ts', `export { useExpiredLink } from './use-expired-link'`);
    write(ws, 'src/page/theme.ts', `export const useTheme = () => ({ theme: 'light' as string })`);
    write(ws, 'src/hooks/use-router.ts', `export const useGo = () => (_: { to: string }) => {}`);
    const componentPath = write(ws, 'src/page/expired-link.tsx', componentBody);
    return { ws, componentPath };
  }

  it('uses initial state, mocks functions and rests values from other calls; follows a relative re-export', () => {
    const { ws, componentPath } = pageWorkspace(`import { useExpiredLink } from './hooks'
export function ExpiredLink() {
  const { theme, loading, open, goToLogin } = useExpiredLink()
  return (
    <div>
      <h1>Link expired</h1>
      <p>{theme}</p>
      {open && <p>Still open</p>}
      <button disabled={loading}>Resend</button>
      <button onClick={goToLogin}>Log In</button>
    </div>
  )
}`);
    const out = code(ws, componentPath, 'intermediate');
    // open: true is the hook's real first render; the type-based value would be false
    expect(out).toContain('useExpiredLink: vi.fn(() => ({ theme: null, loading: false, open: true, goToLogin: vi.fn() })),');
    expect(out).toContain(`it('calls goToLogin from useExpiredLink when "Log In" is clicked'`);
    expect(code(ws, componentPath, 'advanced')).toContain('open: false');
  });

  it('refuses when the component reads into a value the hook gets from another call', () => {
    const { ws, componentPath } = pageWorkspace(`import { useExpiredLink } from './use-expired-link'
export function ExpiredLink() {
  const { theme } = useExpiredLink()
  return <h1>{theme.toUpperCase()}</h1>
}`);
    const res = generate(ws, componentPath, 'intermediate');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('the component reads properties of "theme", and useExpiredLink gets it from useTheme().');
  });

  it('refuses a hook that does not end in one return object', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/use-mode.ts',
      `export function useMode(flag: boolean) { if (flag) return { mode: 'a' }; return { mode: 'b' } }`
    );
    const componentPath = write(
      ws,
      'src/mode.tsx',
      `import { useMode } from './use-mode'
export function Mode() { const { mode } = useMode(true); return <h1>{mode}</h1> }`
    );
    const res = generate(ws, componentPath, 'intermediate');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('useMode does not end in a single `return { … }`');
  });

  it('a hook behind a path alias needs a declared result; with one it gets a partial mock', () => {
    const body = `import { useSession } from '@/hooks/session'
export function Greeting() { const { name } = useSession(); return <h1>{name}</h1> }`;
    const undeclared = createWorkspace();
    write(undeclared, 'src/hooks/session.ts', `export const useSession = () => ({ name: 'Ana' })`);
    const refused = generate(undeclared, write(undeclared, 'src/greeting.tsx', body), 'intermediate');
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain('it comes from "@/hooks/session", a path alias Intermediate does not resolve');
    expect(refused.output).toContain('Declare its result in ruckus.json "fixtures" under "useSession", or use --mode advanced.');

    const declared = createWorkspace({ useSession: { name: 'Bea' } });
    write(declared, 'src/hooks/session.ts', `export const useSession = () => ({ name: 'Ana' })`);
    const out = code(declared, write(declared, 'src/greeting.tsx', body), 'intermediate');
    expect(out).toContain(`vi.mock('@/hooks/session', async (importOriginal) => ({`);
    expect(out).toContain('useSession: vi.fn(() => ({ name: "Bea" })),');
  });
});

describe('Intermediate render environment', () => {
  it('follows relative imports for browser stubs, not aliases', () => {
    const ws = createWorkspace();
    const stub = '(globalThis as any).ResizeObserver ??=';
    write(ws, 'src/ui/switch.tsx', `import { Switch as S } from 'radix-ui'\nexport const Switch = S.Root`);
    const relative = write(ws, 'src/row.tsx', `import { Switch } from './ui/switch'\nexport function Row() { return <div><h3>Alerts</h3><Switch /></div> }`);
    expect(code(ws, relative, 'intermediate')).toContain(stub);
    const aliased = write(ws, 'src/alias-row.tsx', `import { Switch } from '@/ui/switch'\nexport function AliasRow() { return <div><h3>Alerts</h3><Switch /></div> }`);
    expect(code(ws, aliased, 'intermediate')).not.toContain(stub);
    expect(code(ws, aliased, 'advanced')).toContain(stub);
  });
});

describe('skipped scenarios are reported with a reason', () => {
  it('reports closed overlays, mixed text, repeated samples and text-less branches', () => {
    const ws = createWorkspace();
    write(ws, 'src/popover.tsx', `export const Popover = (p: any) => p.children; export const PopoverContent = Popover`);
    const componentPath = write(
      ws,
      'src/panel.tsx',
      `import { Popover, PopoverContent } from './popover'
interface Option { value: string; label: string }
export function Panel({ title, count, options, columns, avatarUrl }: { title: string; count: number; options: Option[]; columns: Array<{ title: string }>; avatarUrl?: string }) {
  return (
    <div>
      <h1>{title}</h1>
      <span>({count} items)</span>
      <Popover><PopoverContent>{options.map((o) => <p key={o.value}>{o.label}</p>)}</PopoverContent></Popover>
      <table><thead><tr>{columns.map((c) => <th key={c.title}>{c.title}</th>)}</tr></thead></table>
      {avatarUrl && <img src={avatarUrl} alt="" />}
    </div>
  )
}`
    );
    for (const mode of ['intermediate', 'advanced'] as const) {
      const res = generate(ws, componentPath, mode);
      expect(res.exitCode, res.output).toBe(0);
      expect(res.output).toContain('renders items from options: it is inside overlay content');
      expect(res.output).toContain('renders count: the value is part of a longer text');
      expect(res.output).toContain('renders title: its sample text "Test title" also appears in another prop');
      expect(res.output).toContain('renders avatarUrl when provided: the branch shows no text of its own');
      // The same reasons are written into the test file
      expect(res.generatedCode).toContain('renders items from options');
    }
  });
});

describe('negative fixtures', () => {
  it('an overlay rendered open asserts its content', () => {
    const ws = createWorkspace();
    write(ws, 'src/popover.tsx', `export const Popover = (p: any) => p.children; export const PopoverContent = Popover`);
    const componentPath = write(
      ws,
      'src/open-menu.tsx',
      `import { Popover, PopoverContent } from './popover'
export function OpenMenu({ items }: { items: Array<{ id: string; label: string }> }) {
  return <Popover open><PopoverContent>{items.map((i) => <p key={i.id}>{i.label}</p>)}</PopoverContent></Popover>
}`
    );
    expect(code(ws, componentPath, 'advanced')).toContain(`it('renders items from items'`);
  });

  it('a component that renders its own router gets no MemoryRouter', () => {
    const ws = createWorkspace();
    write(ws, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '19.0.0', 'react-router-dom': '7.0.0' } }));
    const componentPath = write(
      ws,
      'src/app-shell.tsx',
      `import { BrowserRouter, Link } from 'react-router-dom'
export function AppShell() { return <BrowserRouter><h1>Shell</h1><Link to="/a">A</Link></BrowserRouter> }`
    );
    expect(code(ws, componentPath, 'advanced')).not.toContain('MemoryRouter');
  });
});
