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

/**
 * How far a mode may follow imports. Basic reads only the component file; Intermediate
 * follows relative paths by their file name; only Advanced resolves tsconfig path aliases.
 */
export type ModuleReach = 'local' | 'relative' | 'project';

const RELATIVE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js'];

/**
 * A relative import (`./useExpiredLink`, `../types`) as a project file, found by file name
 * alone: no tsconfig, no aliases, no packages.
 */
export function resolveRelativeModule(specifier: string, fromFile: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    ...(RELATIVE_EXTENSIONS.some((ext) => base.endsWith(ext)) ? [base] : []),
    ...RELATIVE_EXTENSIONS.map((ext) => base + ext),
    ...RELATIVE_EXTENSIONS.map((ext) => path.join(base, `index${ext}`)),
  ];
  return candidates.find((file) => !file.endsWith('.d.ts') && ts.sys.fileExists(file));
}

export function resolveWithin(reach: ModuleReach, specifier: string, fromFile: string): string | undefined {
  if (reach === 'local') return undefined;
  return reach === 'relative' ? resolveRelativeModule(specifier, fromFile) : resolveLocalModule(specifier, fromFile);
}

const declaredPackagesCache = new Map<string, Set<string>>();

/**
 * Whether a bare specifier names a package the project declares (package.json
 * dependencies, devDependencies, peerDependencies) or a Node built-in. A bare specifier
 * that is neither (`@/hooks/useRouter`, `~/lib`) is a project path alias. Reads
 * package.json only: nothing is resolved.
 */
export function isDeclaredPackage(specifier: string, fromFile: string): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('node:')) return !specifier.startsWith('.');
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
  const pkgPath = ts.findConfigFile(path.dirname(fromFile), ts.sys.fileExists, 'package.json');
  if (!pkgPath) return true; // nothing to tell them apart: treat as a package
  let names = declaredPackagesCache.get(pkgPath);
  if (!names) {
    names = new Set();
    try {
      const pkg = JSON.parse(ts.sys.readFile(pkgPath) ?? '{}') as Record<string, Record<string, string> | undefined>;
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const dep of Object.keys(pkg[field] ?? {})) names.add(dep);
      }
    } catch {
      // unreadable package.json: no names
    }
    declaredPackagesCache.set(pkgPath, names);
  }
  return names.has(name) || NODE_BUILTINS.has(name);
}

const NODE_BUILTINS = new Set(['fs', 'path', 'url', 'util', 'events', 'crypto', 'os', 'stream', 'buffer', 'process']);
