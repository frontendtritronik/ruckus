import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Runs a freshly generated test file with the target project's own Vitest, so the CLI can
 * report it honestly: validated (its tests pass), failing (written, but its tests fail), or
 * not run (no Vitest found, or the project's Vitest config does not pick the file up).
 */

export type GeneratedTestStatus = 'validated' | 'failing' | 'not-run';

export interface GeneratedTestRun {
  status: GeneratedTestStatus;
  /** Vitest's own output (verbose reporter, no colors). */
  vitestOutput?: string;
  passed?: number;
  failed?: number;
  total?: number;
  /** not-run / failing without a test summary: why. */
  reason?: string;
  /** The command, for the user to run again. */
  command?: string;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

/** The nearest directory above `fromFile` with Vitest installed, and Vitest's entry script. */
export function findVitest(fromFile: string): { root: string; bin: string } | undefined {
  let dir = path.dirname(path.resolve(fromFile));
  for (;;) {
    const bin = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (fs.existsSync(bin)) return { root: dir, bin };
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function runGeneratedTest(testFile: string, options: { timeoutMs?: number } = {}): GeneratedTestRun {
  const vitest = findVitest(testFile);
  if (!vitest) {
    return {
      status: 'not-run',
      reason: 'Vitest is not installed in this project (no node_modules/vitest above the test file).',
    };
  }
  const relative = path.relative(vitest.root, path.resolve(testFile)).split(path.sep).join('/');
  const command = `npx vitest run ${relative}`;
  const result = spawnSync(process.execPath, [vitest.bin, 'run', relative, '--reporter=verbose'], {
    cwd: vitest.root,
    encoding: 'utf-8',
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });
  const vitestOutput = stripAnsi(`${result.stdout ?? ''}${result.stderr ?? ''}`).trim();

  if (result.error) {
    const timedOut = (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    return {
      status: 'failing',
      command,
      vitestOutput,
      reason: timedOut
        ? `Vitest did not finish within ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s.`
        : `Vitest could not be started: ${result.error.message}`,
    };
  }

  const summary = parseVitestSummary(vitestOutput);
  if (!summary) {
    if (/No test files? found/i.test(vitestOutput)) {
      return {
        status: 'not-run',
        command,
        vitestOutput,
        reason: `the project's Vitest config does not include ${relative} (check "include" in vitest.config).`,
      };
    }
    return {
      status: result.status === 0 ? 'not-run' : 'failing',
      command,
      vitestOutput,
      reason: result.status === 0 ? 'Vitest reported no test results.' : `Vitest exited with code ${result.status} before running the tests.`,
    };
  }
  const failing = summary.failed > 0 || result.status !== 0;
  return {
    status: failing ? 'failing' : 'validated',
    command,
    vitestOutput,
    ...summary,
    ...(failing && summary.failed === 0 ? { reason: `Vitest exited with code ${result.status}.` } : {}),
  };
}

/** `Tests  3 passed | 1 failed (4)` → counts. Undefined when Vitest printed no test summary. */
export function parseVitestSummary(output: string): { passed: number; failed: number; total: number } | undefined {
  const line = stripAnsi(output)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => /^Tests\s+.*\(\d+\)$/.test(l));
  if (!line) return undefined;
  const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(line)?.[1] ?? 0);
  return { passed: count('passed'), failed: count('failed'), total: Number(/\((\d+)\)$/.exec(line)![1]) };
}

/** The lines the CLI prints after the run, and the exit code it ends with. */
export function formatRunReport(run: GeneratedTestRun): { lines: string[]; exitCode: number } {
  const lines: string[] = [''];
  if (run.vitestOutput) lines.push(run.vitestOutput, '');
  switch (run.status) {
    case 'validated':
      lines.push(`Result: ✓ ${run.passed} of ${run.total} tests passed. Status: validated.`);
      return { lines, exitCode: 0 };
    case 'failing': {
      const counts = run.total !== undefined ? `${run.failed} of ${run.total} tests failed` : 'the tests did not run to the end';
      lines.push(
        `Result: ✗ ${counts}${run.reason ? ` (${run.reason})` : ''}. Status: generated, not validated.`,
        'The test file was kept. Check the failures above, then fix the test or the setup it needs,',
        `and run it again with: ${run.command}`
      );
      return { lines, exitCode: 2 };
    }
    case 'not-run':
      lines.push(`Result: not run: ${run.reason} Status: generated, not validated.`);
      if (run.command) lines.push(`Run it yourself with: ${run.command}`);
      return { lines, exitCode: 0 };
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
}
