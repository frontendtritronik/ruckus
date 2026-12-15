import * as path from 'node:path';

export function resolveComponentImportPath(testFilePath: string, componentFilePath: string): string {
  const testDir = path.dirname(path.resolve(testFilePath));
  const resolvedComponent = path.resolve(componentFilePath);
  let rel = path.relative(testDir, resolvedComponent);

  // Normalize path separators to POSIX style for TS imports
  rel = rel.split(path.sep).join('/');

  // Strip .tsx / .ts extension
  rel = rel.replace(/\.(tsx|ts)$/, '');

  if (!rel.startsWith('.')) {
    rel = `./${rel}`;
  }

  return rel;
}

/**
 * Re-expresses a module specifier written in `fromFile` so it resolves the same module
 * from `testFilePath`. Only relative specifiers change; package names and tsconfig aliases
 * (`@/api`) resolve identically from anywhere in the project. Extensions are kept as written.
 */
export function rebaseModuleSpecifier(
  specifier: string,
  fromFile: string,
  testFilePath: string
): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../') && specifier !== '.' && specifier !== '..') {
    return specifier;
  }
  const target = path.resolve(path.dirname(path.resolve(fromFile)), specifier);
  let rel = path.relative(path.dirname(path.resolve(testFilePath)), target).split(path.sep).join('/');
  if (rel === '') rel = '.';
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}
