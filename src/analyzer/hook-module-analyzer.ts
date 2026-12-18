import * as fs from 'node:fs';
import ts from 'typescript';
import { resolveLocalModule } from './module-resolver.js';
import { UNKNOWN, literalValue } from './core/literal-value.js';

/**
 * A function that sits at the network boundary of a query/mutation (e.g. `loginWithCredentials`
 * from `auth.api.ts`). Integration tests mock exactly these functions and keep everything above
 * them (custom hooks, TanStack Query, stores) real.
 */
export interface NetworkBoundaryRef {
  /**
   * How the test refers to the request function: an export (`fetchUsers`), or a method of an
   * exported object (`authProvider.forgotPassword`).
   */
  exportName: string;
  /** For a method of an exported object: the export to import and mock (`authProvider`). */
  objectExport?: string;
  /** For a method of an exported object: the method (`forgotPassword`). */
  member?: string;
  /** From a useMutation (sent on submit) or a query (sent on mount). */
  trigger?: 'mount' | 'submit';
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
  /** Literal initial values of the Zustand store created in the module. */
  initialState?: Record<string, unknown>;
  /** Why the hook could not be analyzed, when applicable. */
  unresolvedReason?: string;
  /** Server state: the hook's data is the request's result unchanged. */
  passthrough?: boolean;
  /** Server state: what transforms the result first (`authAdapter`, `toLoginResultModel`). */
  transformedBy?: string;
  /**
   * Server state: the hook returns the query/mutation result (`return useQuery(…)`,
   * `return { ...query, extra }`). `false` for a page hook that only uses one inside and
   * returns its own object (`{ form, handleSubmit }`): unit tests mock it as a page hook.
   */
  returnsResult?: boolean;
}

/**
 * Whether a useQuery/useMutation call hands the request's result to the component
 * unchanged: `queryFn: getProfile`, `() => getProfile()`, `async (c) => { const r = await
 * login(c); return r }`. A `select`, or returning `toModel(response)`, transforms it.
 */
export function analyzeResultFlow(call: ts.CallExpression): { passthrough: boolean; transformedBy?: string } {
  const options = call.arguments[0];
  if (!options || !ts.isObjectLiteralExpression(options)) return { passthrough: false };
  let fn: ts.Expression | undefined;
  for (const prop of options.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
    if (prop.name.text === 'select') {
      const select = prop.initializer;
      return { passthrough: false, transformedBy: ts.isIdentifier(select) ? select.text : 'select' };
    }
    if (prop.name.text === 'queryFn' || prop.name.text === 'mutationFn') fn = prop.initializer;
  }
  if (!fn) return { passthrough: false };
  if (ts.isIdentifier(fn)) return { passthrough: true };
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return { passthrough: false };

  const unwrap = (e: ts.Expression): ts.Expression => {
    while (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
    return e;
  };
  const verdict = (returned: ts.Expression, assigned: Map<string, ts.Expression>): { passthrough: boolean; transformedBy?: string } => {
    let e = unwrap(returned);
    if (ts.isIdentifier(e) && assigned.has(e.text)) e = unwrap(assigned.get(e.text)!);
    if (ts.isCallExpression(e)) {
      // `toModel(response)` / `toModel(await login(c))` transform; `login(c)` is the request itself
      const isRequest = e.arguments.every((a) => {
        const u = unwrap(a);
        return !ts.isCallExpression(u) && !(ts.isIdentifier(u) && assigned.has(u.text));
      });
      if (isRequest && !ts.isPropertyAccessExpression(e.expression)) return { passthrough: true };
      return { passthrough: false, transformedBy: e.expression.getText() };
    }
    return { passthrough: false, transformedBy: `the object ${ts.isObjectLiteralExpression(e) ? 'built' : 'returned'} in ${prop(call)}` };
  };
  if (!ts.isBlock(fn.body)) return verdict(fn.body, new Map());

  const assigned = new Map<string, ts.Expression>();
  let returned: ts.Expression | undefined;
  for (const stmt of fn.body.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) assigned.set(d.name.text, d.initializer);
      }
    }
    if (ts.isReturnStatement(stmt) && stmt.expression) returned = stmt.expression;
  }
  return returned ? verdict(returned, assigned) : { passthrough: false };
}

function prop(call: ts.CallExpression): string {
  return call.expression.getText() === 'useMutation' ? 'mutationFn' : 'queryFn';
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

/**
 * The state object a Zustand `create`/`createStore` initializer returns
 * (`(set) => ({ status: 'idle', user: null, login: … })`), keeping literal values only.
 */
function findZustandInitialState(sourceFile: ts.SourceFile): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  const returnedObject = (fn: ts.ArrowFunction | ts.FunctionExpression): ts.ObjectLiteralExpression | undefined => {
    let body: ts.Node = fn.body;
    while (ts.isParenthesizedExpression(body as ts.Expression)) body = (body as ts.ParenthesizedExpression).expression;
    if (ts.isObjectLiteralExpression(body)) return body;
    if (ts.isBlock(body)) {
      const ret = body.statements.find(ts.isReturnStatement);
      let expr = ret?.expression;
      while (expr && ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (expr && ts.isObjectLiteralExpression(expr)) return expr;
    }
    return undefined;
  };
  const searchInitializer = (node: ts.Node): void => {
    if (found) return;
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node))) {
      const obj = returnedObject(node);
      if (obj) {
        const value = literalValue(obj) as Record<string, unknown>;
        found = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== UNKNOWN));
        return;
      }
    }
    ts.forEachChild(node, searchInitializer);
  };
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && /^(create|createStore)\b/.test(node.expression.getText())) {
      for (const arg of node.arguments) searchInitializer(arg);
      if (found) return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

export function parseModule(file: string): ts.SourceFile | undefined {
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
  /** `fetchX(...)` gives "fetchX"; `api.fetchX(...)` gives "api.fetchX". */
  const calleeName = (expr: ts.Expression): string | undefined => {
    if (ts.isIdentifier(expr)) return expr.text;
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && ts.isIdentifier(expr.name)) {
      return `${expr.expression.text}.${expr.name.text}`;
    }
    return undefined;
  };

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
        // `toModel(await login(c))`: the awaited call is the request, not the transform around it
        const awaited: string[] = [];
        const findAwaited = (node: ts.Node): void => {
          if (ts.isAwaitExpression(node) && ts.isCallExpression(node.expression)) {
            const name = calleeName(node.expression.expression);
            if (name) awaited.push(name);
          }
          ts.forEachChild(node, findAwaited);
        };
        const body = ts.isAwaitExpression(value.body) ? value.body.expression : value.body;
        if (body !== value.body) findAwaited(body);
        else findAwaited(value.body);
        if (awaited.length > 0) names.push(...awaited);
        else if (ts.isCallExpression(body) && calleeName(body.expression)) {
          names.push(calleeName(body.expression)!);
        }
        continue;
      }

      const walk = (node: ts.Node): void => {
        if (ts.isAwaitExpression(node) && ts.isCallExpression(node.expression)) {
          const name = calleeName(node.expression.expression);
          if (name) names.push(name);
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
    // `authProvider.forgotPassword`: a method of an imported project object
    const [local, member] = name.split('.') as [string, string | undefined];
    const imported = importMap.get(local);
    const moduleFile = imported ? resolveLocalModule(imported.source, fromFile) : undefined;
    if (!imported || !moduleFile || imported.importedName === 'default') {
      // a method of something that is not imported (`response.json()`) is not a request
      if (!member || imported) unresolved.push(name);
      continue;
    }
    const exportName = member ? `${imported.importedName}.${member}` : imported.importedName;
    boundaries.push({
      exportName,
      ...(member ? { objectExport: imported.importedName, member } : {}),
      moduleFile,
      evidence: `${evidencePrefix} calls ${exportName} from "${imported.source}"`,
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

export function findExportedDeclaration(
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
      initialState: findZustandInitialState(sourceFile),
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
    // each request keeps the call it belongs to: a hook may load with useQuery and submit
    // with useMutation
    const boundaries: NetworkBoundaryRef[] = [];
    const unresolved: string[] = [];
    for (const call of serverStateCalls) {
      const found = resolveRequestFunctions(findRequestFunctionNames(call), importMap, moduleFile, hookName);
      const trigger = call.expression.getText() === 'useMutation' ? 'submit' : 'mount';
      for (const b of found.boundaries) {
        if (!boundaries.some((x) => x.exportName === b.exportName)) boundaries.push({ ...b, trigger });
      }
      unresolved.push(...found.unresolved);
    }

    let unresolvedReason: string | undefined;
    if (boundaries.length === 0) {
      unresolvedReason =
        unresolved.length > 0
          ? `request function(s) ${unresolved.join(', ')} used by "${hookName}" are not imported from a mockable project module.`
          : `no queryFn/mutationFn request call could be identified in "${hookName}".`;
    }

    const flow = analyzeResultFlow(serverStateCalls[0]!);
    return {
      moduleFile,
      kind: 'server-state',
      returnsResult: returnsServerState(decl, serverStateCalls),
      networkBoundaries: boundaries,
      passthrough: flow.passthrough,
      transformedBy: flow.transformedBy,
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

/** Whether the hook returns one of its useQuery/useMutation results (whole or spread). */
function returnsServerState(
  decl: { body?: ts.Node; initializer?: ts.Expression },
  calls: ts.CallExpression[]
): boolean {
  const body = decl.body;
  if (!body) return true; // not a function body we can read: keep the server-state reading
  const returned: ts.Expression[] = [];
  if (!ts.isBlock(body)) returned.push(body as ts.Expression);
  else {
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) returned.push(node.expression);
      ts.forEachChild(node, visit);
    };
    body.statements.forEach(visit);
  }
  const isResult = (expr: ts.Expression): boolean => {
    let e = expr;
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    if (ts.isCallExpression(e)) return calls.includes(e);
    if (ts.isIdentifier(e)) {
      const holder = calls.find((c) => ts.isVariableDeclaration(c.parent) && ts.isIdentifier(c.parent.name) && c.parent.name.text === e.text);
      return Boolean(holder);
    }
    if (ts.isObjectLiteralExpression(e)) {
      return e.properties.some((p) => ts.isSpreadAssignment(p) && isResult(p.expression));
    }
    return false;
  };
  return returned.some(isResult);
}
