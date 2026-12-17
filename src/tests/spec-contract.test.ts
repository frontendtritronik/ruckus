import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';
import { applyConfidencePolicy } from '../scenarios/evidence.js';
import { MODEL_VERSION } from '../model/component-model.js';
import { analyzeIntermediateComponent } from '../analyzer/intermediate-analyzer.js';
import { planIntermediateScenarios } from '../scenarios/intermediate-scenarios.js';
import { parseTsxFile } from '../analyzer/tsx-parser.js';
import type { TestFileModel } from '../model/test-model.js';

/**
 * The generator's contract (fe-toolkit decision, §5): every scenario carries evidence (source
 * range, recognized pattern, confidence) and low-confidence ones are drafts only; no value is
 * made up for a prop whose type has none; a package component whose provider the test does
 * not render is refused.
 */

const tempDirs: string[] = [];

function createWorkspace(ruckusJson?: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-contract-'));
  tempDirs.push(dir);
  write(
    dir,
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx', strict: true },
    })
  );
  write(dir, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '19.0.0', '@refinedev/core': '5.0.0' } }));
  if (ruckusJson) write(dir, 'ruckus.json', JSON.stringify(ruckusJson));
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

const NOTE = `export function Note({ title, note, onSave }: { title: string; note?: string; onSave: () => void }) {
  return (
    <div>
      <h2>{title}</h2>
      {note && <p>Has a note</p>}
      <button onClick={onSave}>Save</button>
    </div>
  )
}`;

describe('scenario evidence', () => {
  it.each(['basic', 'intermediate', 'advanced'] as const)('%s: every test names the pattern and source lines it came from', (mode) => {
    const ws = createWorkspace();
    const file = write(ws, 'src/note.tsx', NOTE);
    const res = generate(ws, file, mode);
    expect(res.exitCode, res.output).toBe(0);
    const out = res.generatedCode!;
    const tests = out.split('\n').filter((l) => /^\s*it\(/.test(l)).length;
    const evidence = out.split('\n').filter((l) => /^\s*\/\/ Evidence: /.test(l)).length;
    expect(tests).toBeGreaterThan(0);
    expect(evidence).toBe(tests);
    // `{note && <p>Has a note</p>}` is line 5; the Save button's onClick is on line 6
    expect(out).toContain('// Evidence: conditional-render at note.tsx:5 (high)');
    expect(out).toContain('// Evidence: click-handler at note.tsx:6 (high)');
  });

  it('marks a scenario that relies on a generated mock value as medium confidence', () => {
    const ws = createWorkspace();
    write(
      ws,
      'src/use-page.ts',
      `import { useState } from 'react'
export const usePage = () => {
  const [busy] = useState(false)
  const leave = () => {}
  return { busy, leave }
}`
    );
    const file = write(
      ws,
      'src/page.tsx',
      `import { usePage } from './use-page'
export function Page() {
  const { leave } = usePage()
  return <button onClick={leave}>Leave</button>
}`
    );
    const res = generate(ws, file, 'intermediate');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain(
      '// Evidence: click-handler at page.tsx:4 (high); page-hook-result at page.tsx:3 (medium)'
    );
    expect(res.output).toContain('calls leave from usePage when "Leave" is clicked (medium confidence');
  });

  it('versions the model, and turns scenarios without evidence or with low confidence into drafts', () => {
    const ws = createWorkspace();
    const file = write(ws, 'src/note.tsx', NOTE);
    const parsed = parseTsxFile(file);
    const plan = planIntermediateScenarios(analyzeIntermediateComponent(parsed.sourceFile!), './note', path.join(ws, 'src/note.test.tsx'));
    const model = plan.testFileModel!;
    expect(model.modelVersion).toBe(MODEL_VERSION);
    expect(model.scenarios.every((s) => s.evidence.length > 0 && s.evidence.every((e) => e.lines.start > 0))).toBe(true);

    const [first, second, ...rest] = model.scenarios;
    const tampered: TestFileModel = {
      ...model,
      scenarios: [
        { ...first!, evidence: [] },
        { ...second!, evidence: [{ ...second!.evidence[0]!, confidence: 'low' }] },
        ...rest,
      ],
    };
    const result = applyConfidencePolicy(tampered);
    expect(result.scenarios.map((s) => s.title)).toEqual(rest.map((s) => s.title));
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { title: first!.title, reason: 'draft only: no source evidence was recorded for it.' },
        expect.objectContaining({ title: second!.title, reason: expect.stringContaining('draft only: low-confidence evidence') }),
      ])
    );
  });
});

describe('no made-up prop values (Advanced)', () => {
  it('a generic type that reduces to string gets a string sample', () => {
    const ws = createWorkspace();
    const file = write(
      ws,
      'src/field.tsx',
      `export function Field<K extends string>({ name }: { name: K }) {
  return <label>{name}</label>
}`
    );
    const res = generate(ws, file, 'advanced');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain('name={"Test name"}');
    expect(res.output).not.toContain('UNSUPPORTED_PROP_ADVANCED');
  });

  it('a template literal type is not given a plain string', () => {
    const ws = createWorkspace();
    const file = write(
      ws,
      'src/tag.tsx',
      `export function Tag({ id }: { id: \`item-\${number}-\${'a' | 'b'}\` }) {
  return <h3>Tag</h3>
}`
    );
    const res = generate(ws, file, 'advanced');
    expect(res.generatedCode ?? '').not.toContain('id={"Test id"}');
  });

  it('skips a conditional scenario that needs an optional prop no value can be built for', () => {
    const ws = createWorkspace();
    const file = write(
      ws,
      'src/chart.tsx',
      `import type { ChartLegend } from 'chart-lib'
export function Chart({ legend }: { legend?: ChartLegend }) {
  return <div><h3>Revenue</h3>{legend && <p>With legend</p>}</div>
}`
    );
    const res = generate(ws, file, 'advanced');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).not.toContain('legend=');
    expect(res.generatedCode).toContain('// - renders legend when provided: it needs a value for "legend"');
  });
});

describe('package components that need a provider', () => {
  const ROUTES = `import { Authenticated } from '@refinedev/core'
export function Guarded() {
  return (
    <div>
      <h1>Dashboard</h1>
      <Authenticated key="in" fallback={<p>Login</p>}><p>Secret</p></Authenticated>
    </div>
  )
}`;

  it('unit and integration refuse <Authenticated> when nothing renders <Refine>', () => {
    const ws = createWorkspace();
    const file = write(ws, 'src/guarded.tsx', ROUTES);
    const unit = generate(ws, file, 'advanced');
    expect(unit.exitCode).toBe(1);
    expect(unit.output).toContain(
      '<Authenticated> from "@refinedev/core" (guarded.tsx:6) only works inside <Refine>, a unit test does not render it.'
    );
    const integration = generate(ws, file, 'advanced', 'integration');
    expect(integration.exitCode).toBe(1);
    expect(integration.output).toContain('and no ruckus.json "testProviders" entry renders it.');
  });

  it('integration mounts a declared provider that renders <Refine>', () => {
    const ws = createWorkspace({
      testProviders: [
        {
          module: '@refinedev/core',
          imports: [{ from: '@refinedev/core', named: ['Refine'] }],
          wrap: '<Refine>{children}</Refine>',
        },
      ],
    });
    const file = write(ws, 'src/guarded.tsx', ROUTES);
    const res = generate(ws, file, 'advanced', 'integration');
    expect(res.output).not.toContain('only works inside <Refine>');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain('<Refine>');
  });

  it('an entry declared for another module of the package is mounted when its wrap renders the provider', () => {
    const ws = createWorkspace({
      testProviders: [
        { module: '@refinedev/core', imports: [{ from: '@refinedev/core', named: ['Refine'] }], wrap: '<Refine>{children}</Refine>' },
      ],
    });
    const file = write(
      ws,
      'src/home.tsx',
      `import { NavigateToResource } from '@refinedev/react-router'
export function Home() {
  return <div><h1>Home</h1><NavigateToResource /></div>
}`
    );
    const res = generate(ws, file, 'advanced', 'integration');
    expect(res.exitCode, res.output).toBe(0);
    expect(res.generatedCode).toContain('<Refine>');
  });

  it('a provider rendered higher up the render chain counts', () => {
    const ws = createWorkspace();
    write(ws, 'src/guarded.tsx', ROUTES);
    const app = write(
      ws,
      'src/app.tsx',
      `import { Refine } from '@refinedev/core'
import { Guarded } from './guarded'
export function App() {
  return <Refine><h1>App</h1><Guarded /></Refine>
}`
    );
    const res = generate(ws, app, 'advanced');
    expect(res.output).not.toContain('only works inside <Refine>');
  });
});

describe('ruckus.json', () => {
  it('Intermediate stops on a ruckus.json that is not valid JSON instead of ignoring it', () => {
    const ws = createWorkspace();
    write(ws, 'ruckus.json', '{ "fixtures": { "useX": 1 }, }');
    const file = write(ws, 'src/note.tsx', NOTE);
    const res = generate(ws, file, 'intermediate');
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain('[TEST_FIXTURE_CONFIG_INVALID] ruckus.json is not valid JSON');
  });
});
