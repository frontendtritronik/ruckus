import * as fs from 'node:fs';
import type { Diagnostic } from '../model/diagnostic.js';

/**
 * Data fixtures declared by the developer: the `fixtures` section of ruckus.json.
 * Keys are request functions (`getProfile`: what it resolves to, used by integration tests)
 * or hooks (`useAuthProfile`: the `data` it returns, used by unit tests). Values are JSON.
 * A declared fixture replaces the one the generator builds from TypeScript types.
 *
 *   "fixtures": {
 *     "getProfile": { "id": "u1", "name": "Ada Lovelace", "email": "ada@example.com" },
 *     "loginWithCredentials": { "status": "SUCCESS", "data": { "token": "t", "user": { … } } }
 *   }
 */

export type DeclaredFixtures = Record<string, unknown>;

export interface FixtureLoadResult {
  fixtures: DeclaredFixtures;
  diagnostics: Diagnostic[];
}

/** `fetchUsers`, `useProfile`, or a method of an exported object: `authProvider.forgotPassword`. */
const IDENTIFIER = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)?$/;

export function loadDeclaredFixtures(configPath: string): FixtureLoadResult {
  if (!fs.existsSync(configPath)) return { fixtures: {}, diagnostics: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (e) {
    // Intermediate reads only this section, so a broken file must be reported here too
    return {
      fixtures: {},
      diagnostics: [{ code: 'TEST_FIXTURE_CONFIG_INVALID', severity: 'error', message: `ruckus.json is not valid JSON: ${(e as Error).message}` }],
    };
  }
  if (!raw || typeof raw !== 'object' || !('fixtures' in raw)) return { fixtures: {}, diagnostics: [] };
  return validateDeclaredFixtures((raw as Record<string, unknown>).fixtures);
}

export function validateDeclaredFixtures(raw: unknown): FixtureLoadResult {
  const error = (message: string): Diagnostic => ({ code: 'TEST_FIXTURE_CONFIG_INVALID', severity: 'error', message });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { fixtures: {}, diagnostics: [error('"fixtures" must be an object mapping function or hook names to JSON values.')] };
  }
  const diagnostics: Diagnostic[] = [];
  const fixtures: DeclaredFixtures = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!IDENTIFIER.test(name)) {
      diagnostics.push(error(`fixtures: "${name}" is not a function or hook name.`));
      continue;
    }
    fixtures[name] = value;
  }
  return { fixtures, diagnostics };
}
