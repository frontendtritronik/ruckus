import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCreateTestArgs, runCreateTestAndValidate } from '../cli/commands/create-test-command.js';
import { parseVitestSummary } from '../cli/commands/run-generated-test.js';

/**
 * After `create test` writes a file, the CLI runs it with the project's own Vitest and
 * reports validated / failing / not run. A stand-in `node_modules/vitest/vitest.mjs` makes
 * the outcome deterministic here; the real run is checked on sample projects.
 */

const tempDirs: string[] = [];

/** `behavior` decides what the stand-in Vitest prints and its exit code. */
function createWorkspace(behavior?: 'pass' | 'fail' | 'no-files'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-run-'));
  tempDirs.push(dir);
  write(dir, 'package.json', JSON.stringify({ name: 'app', dependencies: { react: '19.0.0' } }));
  if (behavior) {
    const outputs = {
      pass: { text: ' ✓ src/note.spec.tsx > Note > renders title 4ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n', code: 0 },
      fail: {
        text: ' × src/note.spec.tsx > Note > renders title 4ms\n   → Unable to find an element with the text: Test title\n\n Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n',
        code: 1,
      },
      'no-files': { text: 'No test files found, exiting with code 1\n', code: 1 },
    }[behavior];
    write(
      dir,
      'node_modules/vitest/vitest.mjs',
      `process.stdout.write(${JSON.stringify(outputs.text)} + 'args: ' + process.argv.slice(2).join(' ') + '\\n');
process.exit(${outputs.code});`
    );
  }
  write(
    dir,
    'src/note.tsx',
    `export function Note({ title }: { title: string }) { return <div><h2>{title}</h2></div> }`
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

function create(ws: string, extra: string[] = []) {
  const parsed = parseCreateTestArgs([path.join(ws, 'src/note.tsx'), '--mode', 'intermediate', ...extra]);
  if ('error' in parsed) throw new Error(parsed.error);
  const logs: string[] = [];
  const exitCode = runCreateTestAndValidate({ ...parsed, configPath: path.join(ws, 'ruckus.json') }, (t) => logs.push(t));
  return { exitCode, log: logs.join('\n'), testFile: path.join(ws, 'src/note.spec.tsx') };
}

describe('running the generated test', () => {
  it('runs the written file with the project Vitest and reports it validated', () => {
    const ws = createWorkspace('pass');
    const { exitCode, log, testFile } = create(ws);
    expect(exitCode).toBe(0);
    expect(log).toContain('Created:');
    expect(log).toContain("Running the generated test with the project's Vitest...");
    // the file is passed relative to the project root, with the verbose reporter
    expect(log).toContain('args: run src/note.spec.tsx --reporter=verbose');
    expect(log).toContain('Result: ✓ 3 of 3 tests passed. Status: validated.');
    expect(fs.existsSync(testFile)).toBe(true);
  });

  it('keeps a failing file, shows the failures, and exits with 2', () => {
    const ws = createWorkspace('fail');
    const { exitCode, log, testFile } = create(ws);
    expect(exitCode).toBe(2);
    expect(log).toContain('Unable to find an element with the text: Test title');
    expect(log).toContain('Result: ✗ 1 of 3 tests failed. Status: generated, not validated.');
    expect(log).toContain('and run it again with: npx vitest run src/note.spec.tsx');
    expect(fs.existsSync(testFile)).toBe(true);
  });

  it('says why when the project Vitest config does not pick the file up', () => {
    const ws = createWorkspace('no-files');
    const { exitCode, log } = create(ws);
    expect(exitCode).toBe(0);
    expect(log).toContain(`Result: not run: the project's Vitest config does not include src/note.spec.tsx (check "include" in vitest.config).`);
  });

  it('says so when the project has no Vitest', () => {
    const ws = createWorkspace();
    const { exitCode, log } = create(ws);
    expect(exitCode).toBe(0);
    expect(log).toContain('Result: not run: Vitest is not installed in this project');
  });

  it('does not run with --no-run or --dry-run', () => {
    const ws = createWorkspace('fail');
    const skipped = create(ws, ['--no-run']);
    expect(skipped.exitCode).toBe(0);
    expect(skipped.log).not.toContain('Running the generated test');

    const dry = create(ws, ['--dry-run', '--force']);
    expect(dry.exitCode).toBe(0);
    expect(dry.log).not.toContain('Running the generated test');
  });

  it('does not run when nothing was generated', () => {
    const ws = createWorkspace('pass');
    write(ws, 'src/note.tsx', `const helper = () => 1`);
    const { exitCode, log } = create(ws);
    expect(exitCode).toBe(1);
    expect(log).not.toContain('Running the generated test');
  });

  it('reads the counts from the Vitest summary', () => {
    expect(parseVitestSummary(' Test Files  1 passed (1)\n      Tests  4 passed (4)')).toEqual({ passed: 4, failed: 0, total: 4 });
    expect(parseVitestSummary('      Tests  1 failed | 3 passed (4)')).toEqual({ passed: 3, failed: 1, total: 4 });
    expect(parseVitestSummary('\u001b[2m      Tests \u001b[22m 2 passed\u001b[39m (2)')).toEqual({ passed: 2, failed: 0, total: 2 });
    expect(parseVitestSummary('No test files found')).toBeUndefined();
  });
});
