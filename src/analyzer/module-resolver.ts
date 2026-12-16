import * as path from 'node:path';
import ts from 'typescript';

const compilerOptionsCache = new Map<string, ts.CompilerOptions>();

/**
 * Loads compiler options (including `paths` aliases such as `@/*`) from the nearest
 * tsconfig.json above `fromDir`. Results are cached per config file.
 */
export function loadCompilerOptions(fromDir: string): ts.CompilerOptions {
  const configPath = ts.findConfigFile(fromDir, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) return {};

  const cached = compilerOptionsCache.get(configPath);
  if (cached) return cached;

  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    read.config ?? {},
    ts.sys,
    path.dirname(configPath)
  );
  compilerOptionsCache.set(configPath, parsed.options);
  return parsed.options;
}

/**
 * Resolves an import specifier to a project source file (relative imports and tsconfig
 * path aliases). Returns undefined for packages in node_modules, declaration files, or
 * specifiers that cannot be resolved.
 */
export function resolveLocalModule(specifier: string, fromFile: string): string | undefined {
  const options = loadCompilerOptions(path.dirname(fromFile));
  const result = ts.resolveModuleName(
    specifier,
    fromFile,
    {
      ...options,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowJs: true,
    },
    ts.sys
  );

  const resolved = result.resolvedModule;
  if (!resolved || resolved.isExternalLibraryImport) return undefined;
  if (resolved.resolvedFileName.endsWith('.d.ts')) return undefined;
  if (resolved.resolvedFileName.includes(`${path.sep}node_modules${path.sep}`)) return undefined;
  if (resolved.resolvedFileName.includes('/node_modules/')) return undefined;

  return path.resolve(resolved.resolvedFileName);
}
