import type { DataConstraint } from '../../model/component-model.js';
import { OPAQUE } from './literal-value.js';

/**
 * Values of data fixtures: plain JSON-like values, plus FixtureExpr leaves for values that
 * only exist as code (`new Date(...)`, `vi.fn()`). Shared by the analyzer that builds them
 * and the planners that write them into tests and evaluate conditions against them.
 */

export class FixtureExpr {
  constructor(readonly code: string) {}
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** Source code for a fixture value, on one line: `{ name: "Test name", tags: ["Test tag"] }`. */
export function fixtureCode(value: unknown): string {
  if (value instanceof FixtureExpr) return value.code;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(fixtureCode).join(', ')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    const body = entries
      .map(([k, v]) => `${IDENTIFIER.test(k) ? k : JSON.stringify(k)}: ${fixtureCode(v)}`)
      .join(', ');
    return `{ ${body} }`;
  }
  return 'undefined';
}

/** The value as the visibility evaluator sees it: code-only leaves are opaque (truthy, unknown content). */
export function envValue(value: unknown): unknown {
  if (value instanceof FixtureExpr) return OPAQUE;
  if (Array.isArray(value)) return value.map(envValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, envValue(v)]));
  }
  return value;
}

/**
 * The "no results" variant of a fixture: a list becomes `[]`, and so do the lists of an
 * object (`{ items: [...], total: 1 }` → `{ items: [], total: 1 }`). Undefined when the
 * value holds no list.
 */
export function emptyVariant(value: unknown): unknown {
  if (Array.isArray(value)) return [];
  if (value && typeof value === 'object' && !(value instanceof FixtureExpr)) {
    const obj = value as Record<string, unknown>;
    const lists = Object.keys(obj).filter((k) => Array.isArray(obj[k]));
    if (lists.length === 0) return undefined;
    return { ...obj, ...Object.fromEntries(lists.map((k) => [k, []])) };
  }
  return undefined;
}

function valueAt(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Whether a fixture satisfies the conditions a callback checks before acting on it. */
export function satisfiesConstraints(value: unknown, constraints: DataConstraint[]): boolean {
  return constraints.every((c) => {
    const v = valueAt(value, c.path);
    if ('equals' in c && c.equals !== undefined) return v === c.equals;
    if ('notEquals' in c && c.notEquals !== undefined) return v !== c.notEquals;
    if (c.truthy !== undefined) return Boolean(v) === c.truthy;
    return true;
  });
}

/** `data.kind === "authenticated"`, for messages. */
export function describeConstraints(param: string, constraints: DataConstraint[]): string {
  return constraints
    .map((c) => {
      const target = [param, ...c.path].join('.');
      if (c.equals !== undefined) return `${target} === ${JSON.stringify(c.equals)}`;
      if (c.notEquals !== undefined) return `${target} !== ${JSON.stringify(c.notEquals)}`;
      return c.truthy ? target : `!${target}`;
    })
    .join(' && ');
}

/** Field names that read as flags: their resting value is `false` (nothing loading, open or done). */
export const FLAG_NAME = /^(?:is|has|should|can|show)[A-Z]|^(?:loading|open|visible|disabled|pending|submitting|saving|sending|success|error)$/;
