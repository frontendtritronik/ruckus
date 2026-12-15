import * as fs from 'node:fs';
import ts from 'typescript';
import { resolveLocalModule } from './module-resolver.js';

/**
 * A function that sits at the network boundary of a query/mutation (e.g. `loginWithCredentials`
 * from `auth.api.ts`). Integration tests mock exactly these functions and keep everything above
 * them (custom hooks, TanStack Query, stores) real.
 */
export interface NetworkBoundaryRef {
  exportName: string;
  moduleFile: string; // absolute path of the module that exports the function
  evidence: string; // where/how it was detected
}

export interface ImportedBinding {
  source: string;
  importedName: string;
}

export type HookModuleKind = 'server-state' | 'zustand-store' | 'context' | 'unknown';

export interface HookModuleAnalysis {
  moduleFile: string;
  kind: HookModuleKind;
  networkBoundaries: NetworkBoundaryRef[];
  /** For server-state hooks: whether the hook wraps useMutation or a query hook. */
  serverStateKind?: 'query' | 'mutation';
  /** Exported Zustand store that can be reset with `setState(getInitialState(), true)`. */
  storeResetExport?: string;
  /** Why the hook could not be analyzed, when applicable. */
  unresolvedReason?: string;
}

const SERVER_STATE_HOOKS = new Set([
  'useQuery',
  'useSuspenseQuery',
  'useInfiniteQuery',
  'useSuspenseInfiniteQuery',
  'useMutation',
]);

const sourceFileCache = new Map<string, ts.SourceFile>();

/** `create(`, `create<T>(`, `createStore(`, `createStore<{ a: () => void }>(` — generics may contain `>`. */
const ZUSTAND_FACTORY_CALL = /\b(createStore|create)\s*[<(]/;

function parseModule(file: string): ts.SourceFile | undefined {
  const cached = sourceFileCache.get(file);
  if (cached) return cached;
  if (!fs.existsSync(file)) return undefined;

  const text = fs.readFileSync(file, 'utf-8');
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, kind);
  sourceFileCache.set(file, sf);
  return sf;
}

/** Maps local identifiers to the module + export they were imported from (runtime imports only). */
export function collectImportMap(sourceFile: ts.SourceFile): Map<string, ImportedBinding> {
  const map = new Map<string, ImportedBinding>();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const source = stmt.moduleSpecifier.text;

    if (clause.name) {
      map.set(clause.name.text, { source, importedName: 'default' });
    }
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (el.isTypeOnly) continue;
        map.set(el.name.text, {
          source,
          importedName: el.propertyName?.text ?? el.name.text,
        });
      }
    }
  }
  return map;
}

/**
 * Given a `useQuery({...})` / `useMutation({...})` call, returns identifiers that perform the
 * request: a direct `queryFn: fetchX` reference, a concise-arrow call `() => fetchX()`, or awaited
 * calls `await fetchX(...)` inside the function body. Pure transforms such as
 * `return toModel(response)` are intentionally ignored.
 */
export function findRequestFunctionNames(call: ts.CallExpression): string[] {
  const options = call.arguments[0];
  if (!options || !ts.isObjectLiteralExpression(options)) return [];

  const names: string[] = [];
  for (const prop of options.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
    if (prop.name.text !== 'queryFn' && prop.name.text !== 'mutationFn') continue;

    const value = prop.initializer;
    if (ts.isIdentifier(value)) {
      names.push(value.text);
      continue;
    }

    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      if (!ts.isBlock(value.body)) {
        const body = ts.isAwaitExpression(value.body) ? value.body.expression : value.body;
        if (ts.isCallExpression(body) && ts.isIdentifier(body.expression)) {
          names.push(body.expression.text);
        }
        continue;
      }

      const walk = (node: ts.Node): void => {
        if (
          ts.isAwaitExpression(node) &&
          ts.isCallExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression)
        ) {
          names.push(node.expression.expression.text);
        }
        ts.forEachChild(node, walk);
      };
      walk(value.body);
    }
  }

  return Array.from(new Set(names));
}

/** Resolves request-function identifiers to network-boundary refs using a file's imports. */
export function resolveRequestFunctions(
  names: string[],
  importMap: Map<string, ImportedBinding>,
  fromFile: string,
  evidencePrefix: string
): { boundaries: NetworkBoundaryRef[]; unresolved: string[] } {
  const boundaries: NetworkBoundaryRef[] = [];
  const unresolved: string[] = [];

  for (const name of names) {
    const imported = importMap.get(name);
    const moduleFile = imported ? resolveLocalModule(imported.source, fromFile) : undefined;
    if (!imported || !moduleFile || imported.importedName === 'default') {
      unresolved.push(name);
      continue;
    }
    boundaries.push({
      exportName: imported.importedName,
      moduleFile,
      evidence: `${evidencePrefix} calls ${imported.importedName} from "${imported.source}"`,
    });
  }

  return { boundaries, unresolved };
}

function hasExportModifier(node: ts.Node): boolean {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function findExportedDeclaration(
  sourceFile: ts.SourceFile,
  name: string
): { body?: ts.Node; initializer?: ts.Expression } | undefined {
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name && hasExportModifier(stmt)) {
      return { body: stmt.body };
    }
    if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.name.text !== name || !decl.initializer) continue;
        const init = decl.initializer;
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          return { body: init.body, initializer: init };
        }
        return { initializer: init };
      }
    }
  }
  return undefined;
}

function importsZustand(sourceFile: ts.SourceFile): boolean {
  return sourceFile.statements.some(
    (s) =>
      ts.isImportDeclaration(s) &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      /^zustand(\/|$)/.test(s.moduleSpecifier.text)
  );
}

/** `create(...)`, `create<T>()(...)`, `createStore(...)`, `createStore<T>()(...)` */
function isZustandFactoryCall(expr: ts.Expression): boolean {
  if (!ts.isCallExpression(expr)) return false;
  const callee = ts.isCallExpression(expr.expression) ? expr.expression.expression : expr.expression;
  return ts.isIdentifier(callee) && (callee.text === 'create' || callee.text === 'createStore');
}

function findStoreResetExport(sourceFile: ts.SourceFile, hookName: string): string | undefined {
  const factoryFunctions = new Set<string>();
  for (const stmt of sourceFile.statements) {
    // Local factory functions that build a store: const createX = () => createStore(...)
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) &&
          ZUSTAND_FACTORY_CALL.test(decl.initializer.getText())
        ) {
          factoryFunctions.add(decl.name.text);
        }
      }
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      if (ZUSTAND_FACTORY_CALL.test(stmt.body.getText())) {
        factoryFunctions.add(stmt.name.text);
      }
    }
  }

  const hookDecl = findExportedDeclaration(sourceFile, hookName);
  if (hookDecl?.initializer && isZustandFactoryCall(hookDecl.initializer)) {
    return hookName;
  }

  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt) || !hasExportModifier(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const init = decl.initializer;
      if (isZustandFactoryCall(init)) return decl.name.text;
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(init.expression) &&
        factoryFunctions.has(init.expression.text)
      ) {
        return decl.name.text;
      }
    }
  }
  return undefined;
}

/**
 * Follows a custom hook (e.g. `useLoginMutation`, `useAuthSession`) into the module that exports
 * it and classifies what an integration test needs to do with it.
 */
export function analyzeHookModule(hookName: string, moduleFile: string): HookModuleAnalysis {
  const sourceFile = parseModule(moduleFile);
  if (!sourceFile) {
    return {
      moduleFile,
      kind: 'unknown',
      networkBoundaries: [],
      unresolvedReason: `Could not read module ${moduleFile}.`,
    };
  }

  const decl = findExportedDeclaration(sourceFile, hookName);
  if (!decl) {
    return {
      moduleFile,
      kind: 'unknown',
      networkBoundaries: [],
      unresolvedReason: `"${hookName}" is not declared as an exported function in ${moduleFile} (re-exports are not followed).`,
    };
  }

  // Zustand store hook: `export const useBearStore = create(...)` or a wrapper around useStore
  if (importsZustand(sourceFile)) {
    return {
      moduleFile,
      kind: 'zustand-store',
      networkBoundaries: [],
      storeResetExport: findStoreResetExport(sourceFile, hookName),
    };
  }

  const scope = decl.body ?? decl.initializer;
  const serverStateCalls: ts.CallExpression[] = [];
  let usesContext = false;

  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      if (SERVER_STATE_HOOKS.has(callee)) serverStateCalls.push(node);
      if (callee === 'useContext' || callee === 'React.useContext' || callee === 'use') {
        usesContext = true;
      }
    }
    ts.forEachChild(node, walk);
  };
  if (scope) walk(scope);

  if (serverStateCalls.length > 0) {
    const importMap = collectImportMap(sourceFile);
    const names = serverStateCalls.flatMap((c) => findRequestFunctionNames(c));
    const { boundaries, unresolved } = resolveRequestFunctions(
      names,
      importMap,
      moduleFile,
      hookName
    );

    let unresolvedReason: string | undefined;
    if (boundaries.length === 0) {
      unresolvedReason =
        unresolved.length > 0
          ? `request function(s) ${unresolved.join(', ')} used by "${hookName}" are not imported from a mockable project module.`
          : `no queryFn/mutationFn request call could be identified in "${hookName}".`;
    }

    return {
      moduleFile,
      kind: 'server-state',
      networkBoundaries: boundaries,
      serverStateKind: serverStateCalls.some((c) => c.expression.getText() === 'useMutation')
        ? 'mutation'
        : 'query',
      unresolvedReason,
    };
  }

  if (usesContext) {
    return {
      moduleFile,
      kind: 'context',
      networkBoundaries: [],
      unresolvedReason: `"${hookName}" reads React Context; the required provider could not be determined.`,
    };
  }

  return {
    moduleFile,
    kind: 'unknown',
    networkBoundaries: [],
    unresolvedReason: `"${hookName}" does not match a supported pattern (TanStack Query hook or Zustand store).`,
  };
}
