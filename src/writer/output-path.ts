// src/writer/output-path.ts
import * as path from 'node:path';
import type { TestType } from '../model/component-model.js';

/**
 * Default output sits next to the component:
 *   login-page.tsx → login-page.spec.tsx               (unit)
 *   login-page.tsx → login-page.integration.spec.tsx   (integration)
 * Integration files get their own suffix so both kinds can coexist and still match `*.spec.tsx`.
 */
export function resolveOutputTestPath(
  componentPath: string,
  explicitOutput?: string,
  testType: TestType = 'unit'
): string {
  if (explicitOutput) {
    return path.resolve(explicitOutput);
  }
  const dir = path.dirname(path.resolve(componentPath));
  const base = path.basename(componentPath, path.extname(componentPath));
  const suffix = testType === 'integration' ? '.integration.spec.tsx' : '.spec.tsx';
  return path.join(dir, `${base}${suffix}`);
}
