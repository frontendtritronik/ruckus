import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';

/**
 * Generated tests must render the component and assert only what is on screen. These cases
 * come from running the generator over a Refine + Radix + react-hook-form project, where each
 * one produced a failing test.
 */

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-render-safety-'));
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

function code(ws: string, componentPath: string, mode: 'intermediate' | 'advanced' = 'advanced'): string {
  const res = runCreateTest({ componentPath, mode, type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
  expect(res.exitCode, res.output).toBe(0);
  return res.generatedCode!;
}

describe('what is asserted', () => {
  it('lists: items in a closed popover are not asserted; the asserted field is the one rendered as text', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/picker.tsx',
      `import { Popover, PopoverContent, PopoverTrigger } from './popover'
interface Option { value: string; label: string }
export function Picker({ options, tags }: { options: Option[]; tags: Option[] }) {
  return (
    <div>
      <Popover>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent>
          {options.map((o) => <p key={o.value}>{o.label}</p>)}
        </PopoverContent>
      </Popover>
      <ul>{tags.map((t) => <li key={t.value}>{t.label}</li>)}</ul>
    </div>
  )
}`
    );
    write(ws, 'src/popover.tsx', `export const Popover = (p: any) => p.children; export const PopoverTrigger = Popover; export const PopoverContent = Popover`);
    const out = code(ws, componentPath);
    expect(out).not.toContain(`it('renders items from options'`);
    expect(out).toContain(`it('renders items from tags'`);
    expect(out).toContain(`expect(screen.getByText("Test label")).toBeInTheDocument();`);
    expect(out).not.toContain(`getByText("Test value")`);
  });

  it('skips text that is not on screen as asserted: fragments, mixed text, JSX in unused variables, guessed branch text', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/summary.tsx',
      `import { Fragment, type ReactNode } from 'react'
export function Summary({ title, count, actions, imageUrl, loading }: { title: string; count: number; actions: ReactNode[]; imageUrl?: string; loading: boolean }) {
  const emptyState = (<div><h3>No data</h3></div>)
  return (
    <section>
      <h2>{title}</h2>
      <span>({count} items)</span>
      <div>{actions.map((a, i) => <Fragment key={i}>{a}</Fragment>)}</div>
      {imageUrl && <img src={imageUrl} alt="" />}
      {loading ? <p>Retrieving {title}...</p> : <p>Ready</p>}
      <Table empty={emptyState} />
    </section>
  )
}
function Table({ empty }: { empty: ReactNode }) { return <>{empty}</> }`
    );
    const out = code(ws, componentPath);
    expect(out).toContain(`it('renders title'`);
    expect(out).not.toContain(`getByText("1")`); // ({count} items)
    expect(out).not.toContain(`it('renders items from actions'`);
    expect(out).not.toContain('Test imageUrl'); // only an <img src>
    expect(out).not.toContain(`"Retrieving ..."`);
    expect(out).not.toContain(`name: "No data"`);
  });

  it('does not assert a sample text that another prop repeats', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/board.tsx',
      `interface Column { title: string; key: string }
export function Board({ title, columns }: { title: string; columns: Column[] }) {
  return (
    <div>
      <h1>{title}</h1>
      <table><thead><tr>{columns.map((c) => <th key={c.key}>{c.title}</th>)}</tr></thead></table>
    </div>
  )
}`
    );
    expect(code(ws, componentPath)).not.toContain(`it('renders title'`);
  });
});

describe('prop values', () => {
  it('components, refs and imported or inherited props get values that render', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/types.ts',
      `import type { RefObject } from 'react'
import type { Row } from './row'
interface BaseProps { label: string }
export interface CardProps extends BaseProps {
  icon: LucideIcon
  inputRef: RefObject<HTMLInputElement | null>
  columns: Column<string>[]
  rows: Row[]
}
type LucideIcon = (props: { size?: number }) => any
interface Column<T> { id: T }`
    );
    write(ws, 'src/row.ts', `export interface Row { id: string }`);
    const componentPath = write(
      ws,
      'src/card.tsx',
      `import type { CardProps } from './types'
export function Card({ label, icon: Icon, inputRef, columns, rows }: CardProps) {
  return <div><Icon size={12} /><h3>{label}</h3><input ref={inputRef} />{columns.length + rows.length}</div>
}`
    );
    const out = code(ws, componentPath);
    expect(out).toContain('label={"Test label"}'); // inherited from BaseProps, in another file
    expect(out).toContain('icon={() => null}');
    expect(out).toContain('inputRef={{ current: null }}');
    expect(out).toContain('columns={[{ id: "1" }, { id: "2" }]}'); // Column is declared next to the props
    expect(out).toContain('rows={[]}'); // items of a type the analysis cannot see
  });

  it('a complex prop type gets a sample built from the type', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/role-card.tsx',
      `interface Role { name: string; isActive: boolean }
export function RoleCard({ role }: { role: Role | null }) {
  if (!role) return null
  return <h3>{'isActive' in role && role.isActive ? 'Active' : 'Inactive'}</h3>
}`
    );
    const out = code(ws, componentPath);
    expect(out).toContain('role={{ name: "Test name", isActive: true }}');
    expect(out).not.toContain('role={"Test role"}');
  });

  it('react-hook-form props get a real form from a host component', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/profile-form.tsx',
      `import type { UseFormReturn } from 'react-hook-form'
export function ProfileForm({ form, onSubmit }: { form: UseFormReturn<{ name: string }>; onSubmit: () => void }) {
  const name = form.watch('name')
  return <form onSubmit={onSubmit}><h2>Profile {name}</h2><button type="submit">Save</button></form>
}`
    );
    const out = code(ws, componentPath);
    expect(out).toContain(`import { cloneElement } from 'react';`);
    expect(out).toContain('// useForm() must run inside a component: FormHost passes a real form as `form`');
    expect(out).toContain('return <FormProvider {...methods}>{cloneElement(children as ReactElement<any>, { form: methods })}</FormProvider>;');
    expect(out).toContain('form={undefined as any}');
    expect(out).toContain('renderWithProviders(<ProfileForm');
  });
});

describe('render environment', () => {
  it('stubs ResizeObserver when the component or a UI package it renders needs it', () => {
    const ws = createWorkspace();
    const direct = write(
      ws,
      'src/fit-text.tsx',
      `import { useLayoutEffect, useRef } from 'react'
export function FitText({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => { const o = new ResizeObserver(() => {}); if (ref.current) o.observe(ref.current); return () => o.disconnect() }, [])
  return <p><span ref={ref}>{text}</span></p>
}`
    );
    const stub = '(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }; // jsdom has no ResizeObserver';
    expect(code(ws, direct)).toContain(stub);
    write(ws, 'src/ui/switch.tsx', `import { Switch as S } from 'radix-ui'\nexport const Switch = S.Root`);
    const viaChild = write(ws, 'src/toggle-row.tsx', `import { Switch } from './ui/switch'\nexport function ToggleRow() { return <div><h3>Alerts</h3><Switch /></div> }`);
    expect(code(ws, viaChild)).toContain(stub);
    const none = write(ws, 'src/plain.tsx', `export function Plain() { return <h3>Plain</h3> }`);
    expect(code(ws, none)).not.toContain('ResizeObserver');
  });

  it('reports a computed transform of "none" for a vaul drawer, as a browser does', () => {
    const ws = createWorkspace();
    write(ws, 'src/ui/drawer.tsx', `import { Drawer as D } from 'vaul'\nexport const Drawer = D.Root\nexport const DrawerContent = D.Content`);
    const componentPath = write(
      ws,
      'src/filter-drawer.tsx',
      `import { Drawer, DrawerContent } from './ui/drawer'
export function FilterDrawer({ onApply }: { onApply: () => void }) {
  return <Drawer open><DrawerContent><h3>Filters</h3><button onClick={onApply}>Apply Filters</button></DrawerContent></Drawer>
}`
    );
    const out = code(ws, componentPath);
    expect(out).toContain(
      "if (!(window.getComputedStyle as any).ruckusTransform) { const computed = window.getComputedStyle; window.getComputedStyle = Object.assign((el: Element, pseudo?: string | null) => { const style = computed.call(window, el, pseudo); if (!style.transform) Object.defineProperty(style, 'transform', { value: 'none', configurable: true }); return style; }, { ruckusTransform: true }) as unknown as typeof window.getComputedStyle; } // jsdom has no computed transform"
    );
    // vaul also measures with ResizeObserver
    expect(out).toContain('// jsdom has no ResizeObserver');
    const plain = write(ws, 'src/plain.tsx', `export function Plain() { return <h3>Plain</h3> }`);
    expect(code(ws, plain)).not.toContain('getComputedStyle');
  });

  it('intermediate, which does not follow aliases, adds it for an import of a module named "drawer"', () => {
    const ws = createWorkspace();
    write(ws, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '19.0.0', vaul: '1.1.2' } }));
    write(ws, 'src/components/ui/drawer.tsx', `import { Drawer as D } from 'vaul'\nexport const Drawer = D.Root`);
    const componentPath = write(
      ws,
      'src/filter-drawer.tsx',
      `import { Drawer } from '@/components/ui/drawer'
export function FilterDrawer({ onApply }: { onApply: () => void }) {
  return <div><h3>Filters</h3><Drawer /><button onClick={onApply}>Apply Filters</button></div>
}`
    );
    expect(code(ws, componentPath, 'intermediate')).toContain('// jsdom has no computed transform');
    const other = write(
      ws,
      'src/panel.tsx',
      `import { Card } from '@/components/ui/card'\nexport function Panel() { return <div><h3>Panel</h3><Card /></div> }`
    );
    expect(code(ws, other, 'intermediate')).not.toContain('getComputedStyle');
  });

  it('router components get a MemoryRouter; router hooks rest at "/"', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/nav.tsx',
      `import { Link, useLocation } from 'react-router-dom'
export function Nav() {
  const location = useLocation()
  return <nav><h2>Menu</h2><Link to="/a">{location.pathname.startsWith('/a') ? 'A (current)' : 'A'}</Link></nav>
}`
    );
    const out = code(ws, componentPath);
    expect(out).toContain(`useLocation: vi.fn(() => ({ pathname: '/', search: '', hash: '', state: null, key: 'default' })),`);
    expect(out).toContain('<MemoryRouter initialEntries={["/"]}>{ui}</MemoryRouter>');
  });

  it('a typed package hook with no built-in rules is mocked from its type, keeping the package real', () => {
    const ws = createWorkspace();
    write(ws, 'node_modules/fake-auth/package.json', JSON.stringify({ name: 'fake-auth', types: 'index.d.ts' }));
    write(
      ws,
      'node_modules/fake-auth/index.d.ts',
      `export declare function useLogout(): { mutate: () => void; isPending: boolean };
export declare function Authenticated(props: { children?: unknown }): unknown;`
    );
    const componentPath = write(
      ws,
      'src/logout-button.tsx',
      `import { useLogout } from 'fake-auth'
export function LogoutButton() {
  const { mutate: logout, isPending } = useLogout()
  return <div><h3>Session</h3><button disabled={isPending} onClick={() => logout()}>Log out</button></div>
}`
    );
    const res = runCreateTest({ componentPath, mode: 'advanced', type: 'unit', dryRun: true, configPath: path.join(ws, 'ruckus.json') });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain(`vi.mock('fake-auth', async (importOriginal) => ({`);
    expect(res.generatedCode).toContain('useLogout: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),');
    expect(res.output).toContain('Unit tests mock "useLogout" with a value built from its return type.');
  });

  it('react-i18next keeps its real exports (an app i18n setup imports initReactI18next)', () => {
    const ws = createWorkspace();
    const componentPath = write(
      ws,
      'src/greeting.tsx',
      `import { useTranslation } from 'react-i18next'
export function Greeting() { const { t } = useTranslation(); return <h2>{t('hello')}</h2> }`
    );
    expect(code(ws, componentPath)).toContain(`vi.mock('react-i18next', async (importOriginal) => ({`);
  });

  it('a hook only a child uses is mocked, including the child\'s own view-model hook, keeping the module\'s other exports', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/providers/profile.tsx',
      `import { createContext, useContext } from 'react'
export interface Profile { fullName: string }
export const ProfileContext = createContext<{ profile: Profile | null } | undefined>(undefined)
export const useProfile = (): { profile: Profile | null } => { const c = useContext(ProfileContext); if (!c) throw new Error('no provider'); return c }`
    );
    write(ws, 'src/providers/index.ts', `export * from './profile'`);
    write(
      ws,
      'src/header.tsx',
      `import { useProfile } from '@/providers'
export function Header() { const { profile } = useProfile(); return <header>{profile?.fullName}</header> }`
    );
    const componentPath = write(
      ws,
      'src/layout.tsx',
      `import { Header } from './header'
export function Layout() { return <main><Header /><h1>Home</h1></main> }`
    );
    const out = code(ws, componentPath);
    expect(out).toMatch(/vi\.mock\('\.\/providers\/index(\.ts)?', async \(importOriginal\) => \(\{/);
    expect(out).toContain('useProfile: vi.fn(() => ({ profile: { fullName: "Test full name" } })),');
  });

  it('intermediate: a context rendered as <X.Provider> stays real', () => {
    const ws = createWorkspace();
    write(ws, 'src/crumbs/context.ts', `import { createContext } from 'react'\nexport const CrumbContext = createContext<string[]>([])\nexport const formatCrumb = (s: string) => s`);
    const componentPath = write(
      ws,
      'src/crumbs/provider.tsx',
      `import type { ReactNode } from 'react'
import { CrumbContext, formatCrumb } from './context'
export function CrumbProvider({ children }: { children: ReactNode }) {
  return <CrumbContext.Provider value={[formatCrumb('Home')]}><h2>Crumbs</h2>{children}</CrumbContext.Provider>
}`
    );
    const out = code(ws, componentPath, 'intermediate');
    expect(out).toContain(`vi.mock('./context', async (importOriginal) => ({`);
    expect(out).toContain('  formatCrumb: vi.fn(),');
    expect(out).not.toContain('CrumbContext: vi.fn()');
  });
});
