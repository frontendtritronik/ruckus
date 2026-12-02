import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCreateTest } from '../cli/commands/create-test-command.js';
import { rebaseModuleSpecifier } from '../renderer/import-path.js';

const tempDirs: string[] = [];

function workspaceWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-output-'));
  tempDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        jsx: 'react-jsx',
        strict: true,
        moduleResolution: 'Bundler',
        module: 'ESNext',
        baseUrl: '.',
        paths: { '@/*': ['src/*'] },
      },
    })
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAVE_BUTTON = `
import { useState } from 'react';
import { saveNote } from '../api/notes';
import { formatTitle } from '@/lib/format';

export function SaveButton({ title }: { title: string }) {
  const [saved, setSaved] = useState(false);
  const handleClick = async () => {
    await saveNote(formatTitle(title));
    setSaved(true);
  };
  return (
    <section>
      <h2>{title}</h2>
      <button onClick={handleClick}>Save</button>
      {saved && <p>Saved</p>}
    </section>
  );
}
`;

describe('module specifiers follow --output', () => {
  it('rebases only relative specifiers', () => {
    const component = path.resolve('/proj/src/components/save-button.tsx');
    const test = path.resolve('/proj/tests/unit/save-button.spec.tsx');
    expect(rebaseModuleSpecifier('../api/notes', component, test)).toBe('../../src/api/notes');
    expect(rebaseModuleSpecifier('./icon.png', component, test)).toBe('../../src/components/icon.png');
    expect(rebaseModuleSpecifier('@/lib/format', component, test)).toBe('@/lib/format');
    expect(rebaseModuleSpecifier('react-router', component, test)).toBe('react-router');
    // Unchanged when the test sits next to the component
    const sibling = path.resolve('/proj/src/components/save-button.spec.tsx');
    expect(rebaseModuleSpecifier('../api/notes', component, sibling)).toBe('../api/notes');
    expect(rebaseModuleSpecifier('./icon.png', component, sibling)).toBe('./icon.png');
  });

  it('intermediate: mocks and their imports resolve from the output location', () => {
    const ws = workspaceWith({
      'src/components/save-button.tsx': SAVE_BUTTON,
      'src/api/notes.ts': 'export async function saveNote(_: string) {}',
      'src/lib/format.ts': 'export const formatTitle = (t: string) => t;',
    });
    const output = path.join(ws, 'tests/unit/save-button.spec.tsx');
    const res = runCreateTest({
      componentPath: path.join(ws, 'src/components/save-button.tsx'),
      mode: 'intermediate',
      output,
    });

    expect(res.exitCode).toBe(0);
    expect(res.outputPath).toBe(output);
    const code = res.generatedCode ?? '';
    expect(code).toContain(`from '../../src/components/save-button'`);
    expect(code).toContain(`vi.mock('../../src/api/notes'`);
    expect(code).toContain(`from '../../src/api/notes'`);
    expect(code).not.toContain('src/lib/format');
    expect(code).not.toContain(`'../api/notes'`);
  });

  it('intermediate: default output next to the component is unchanged', () => {
    const ws = workspaceWith({
      'src/components/save-button.tsx': SAVE_BUTTON,
      'src/api/notes.ts': 'export async function saveNote(_: string) {}',
      'src/lib/format.ts': 'export const formatTitle = (t: string) => t;',
    });
    const res = runCreateTest({
      componentPath: path.join(ws, 'src/components/save-button.tsx'),
      mode: 'intermediate',
      dryRun: true,
    });
    expect(res.exitCode).toBe(0);
    expect(res.generatedCode).toContain(`vi.mock('../api/notes'`);
  });

  it('advanced unit: hook and service mocks resolve from the output location', () => {
    const ws = workspaceWith({
      'src/features/notes/note-panel.tsx': `
        import { useNotes } from './use-notes';
        export function NotePanel() {
          const { data, isLoading } = useNotes();
          if (isLoading) return <p>Loading notes</p>;
          return <h2>Notes ({data?.length ?? 0})</h2>;
        }
      `,
      'src/features/notes/use-notes.ts': `
        import { useQuery } from '@tanstack/react-query';
        export async function fetchNotes(): Promise<string[]> { return []; }
        export function useNotes() { return useQuery({ queryKey: ['notes'], queryFn: fetchNotes }); }
      `,
    });
    const output = path.join(ws, '__tests__/note-panel.spec.tsx');
    const res = runCreateTest({
      componentPath: path.join(ws, 'src/features/notes/note-panel.tsx'),
      mode: 'advanced',
      type: 'unit',
      output,
      dryRun: true,
    });

    expect(res.exitCode).toBe(0);
    const code = res.generatedCode ?? '';
    expect(code).toContain(`vi.mock('../src/features/notes/use-notes'`);
    expect(code).toContain(`from '../src/features/notes/use-notes'`);
    expect(code).not.toContain(`'./use-notes'`);
  });
});
