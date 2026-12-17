import * as fs from 'node:fs';
import ts from 'typescript';
import type { FixtureModel } from '../../model/component-model.js';
import type { HookResultUsage } from '../type-fixtures.js';
import { resolveRelativeModule } from '../module-resolver.js';
import { FixtureExpr, FLAG_NAME } from './fixture-value.js';

/**
 * Intermediate's mock value for a project hook, read from the hook's own source instead of
 * its type: the object it returns, and where each field comes from inside the hook.
 *
 *   const [loading, setLoading] = useState(false);   → loading: false (its initial value)
 *   const goToLogin = () => navigate('/login');      → goToLogin: vi.fn()
 *   const { theme } = useTheme();                    → theme: null (comes from another call)
 *
 * Initial `useState` values are what the real hook returns on its first render, so the
 * component already copes with them. A field whose value comes from another call is only
 * mocked where the component's own use makes a value safe: called → `vi.fn()`, rendered →
 * `false` for flags and `null` otherwise. When the component reads into such a field, or the
 * hook does not end in one `return { … }`, no value is built.
 *
 * Syntax only: the hook's file is found through relative imports and re-exports, never
 * through tsconfig aliases or the type checker.
 */

type Origin =
  | { kind: 'function' }
  | { kind: 'value'; value: unknown }
  /** From another call or a parameter: `call` names it for the diagnostic. */
  | { kind: 'unknown'; call?: string };

const NOT_LITERAL = Symbol('not-literal');
const MAX_REEXPORT_DEPTH = 3;

export function hookResultFromSource(
  moduleFile: string,
  exportName: string,
  usage: HookResultUsage
): FixtureModel {
  const hook = findHookFunction(moduleFile, exportName, 0);
  if (!hook) {
    return { unavailable: `"${exportName}" is not declared as a function in ${baseName(moduleFile)} or a relative re-export of it.` };
  }
  const returned = returnedObject(hook);
  if (!returned) {
    return { unavailable: `${exportName} does not end in a single \`return { … }\`, so its fields cannot be read from its source.` };
  }

  const scope = collectOrigins(hook);
  const fields = new Map<string, Origin>();
  let spread = false;
  for (const prop of returned.properties) {
    if (ts.isSpreadAssignment(prop)) {
      spread = true;
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      fields.set(prop.name.text, scope.get(prop.name.text) ?? { kind: 'unknown' });
    } else if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name)) {
      fields.set(prop.name.text, { kind: 'function' });
    } else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      fields.set(prop.name.text, originOf(prop.initializer, scope));
    }
  }

  const label = `what ${exportName} returns`;
  if (usage.whole) {
    if (usage.wholeUse === 'call') return { unavailable: `${exportName} returns an object, and the component calls its result.` };
    if (spread) return { unavailable: `${label} spreads another object into its result.` };
    const result: Record<string, unknown> = {};
    for (const [field, origin] of fields) result[field] = restingValue(field, origin, 'value');
    return { value: result, source: 'source' };
  }

  const result: Record<string, unknown> = {};
  for (const { field, use } of usage.fields) {
    const origin = fields.get(field) ?? (spread ? { kind: 'unknown' as const } : undefined);
    if (!origin) return { unavailable: `"${field}" is not part of ${label}.` };
    if (origin.kind === 'unknown' && use === 'member') {
      const from = origin.call ? ` gets it from ${origin.call}` : ' does not set it itself';
      return { unavailable: `the component reads properties of "${field}", and ${exportName}${from}.` };
    }
    if (origin.kind === 'value' && use === 'member' && (origin.value === null || origin.value === undefined)) {
      return { unavailable: `the component reads properties of "${field}", which ${exportName} returns as ${String(origin.value)}.` };
    }
    if (origin.kind === 'value' && use === 'call') {
      return { unavailable: `the component calls "${field}", but ${exportName} returns a value for it.` };
    }
    result[field] = restingValue(field, origin, use);
  }
  return { value: result, source: 'source' };
}

function restingValue(field: string, origin: Origin, use: 'call' | 'member' | 'value'): unknown {
  if (origin.kind === 'function' || use === 'call') return new FixtureExpr('vi.fn()');
  if (origin.kind === 'value') return origin.value;
  return FLAG_NAME.test(field) ? false : null;
}

type HookFunction = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;

/** The hook's declaration in its file, following relative `export { x } from './x'` / `export *`. */
function findHookFunction(file: string, name: string, depth: number): HookFunction | undefined {
  const sf = parse(file);
  if (!sf) return undefined;
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name && stmt.body) return stmt;
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.name.text !== name || !decl.initializer) continue;
        const init = unwrap(decl.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init;
      }
    }
  }
  if (depth >= MAX_REEXPORT_DEPTH) return undefined;
  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly || !stmt.moduleSpecifier) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    let target = name;
    if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      const spec = stmt.exportClause.elements.find((e) => e.name.text === name);
      if (!spec) continue;
      target = spec.propertyName?.text ?? name;
    } else if (stmt.exportClause) {
      continue; // `export * as ns from`
    }
    const next = resolveRelativeModule(stmt.moduleSpecifier.text, file);
    const found = next ? findHookFunction(next, target, depth + 1) : undefined;
    if (found) return found;
  }
  return undefined;
}

/** The object of the hook's only top-level `return { … }` (or `=> ({ … })`). */
function returnedObject(hook: HookFunction): ts.ObjectLiteralExpression | undefined {
  const body = hook.body;
  if (!body) return undefined;
  if (!ts.isBlock(body)) {
    const expr = unwrap(body);
    return ts.isObjectLiteralExpression(expr) ? expr : undefined;
  }
  const returns: ts.ReturnStatement[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return; // returns of nested callbacks are not the hook's
    if (ts.isReturnStatement(node)) returns.push(node);
    ts.forEachChild(node, visit);
  };
  body.statements.forEach(visit);
  if (returns.length !== 1 || !returns[0]!.expression) return undefined;
  const expr = unwrap(returns[0]!.expression);
  return ts.isObjectLiteralExpression(expr) ? expr : undefined;
}

/** Where each name declared at the top of the hook body gets its value. */
function collectOrigins(hook: HookFunction): Map<string, Origin> {
  const scope = new Map<string, Origin>();
  // Module-level helpers and constants come first; the hook's own names shadow them
  const sf = hook.getSourceFile();
  for (const stmt of sf.statements) addDeclarations(stmt, scope);
  for (const param of hook.parameters) {
    for (const name of bindingNames(param.name)) scope.set(name, { kind: 'unknown' });
  }
  if (hook.body && ts.isBlock(hook.body)) {
    for (const stmt of hook.body.statements) addDeclarations(stmt, scope);
  }
  return scope;
}

function addDeclarations(stmt: ts.Statement, scope: Map<string, Origin>): void {
  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    scope.set(stmt.name.text, { kind: 'function' });
    return;
  }
  if (!ts.isVariableStatement(stmt)) return;
  for (const decl of stmt.declarationList.declarations) {
    const init = decl.initializer ? unwrap(decl.initializer) : undefined;
    const callee = init && ts.isCallExpression(init) ? calleeName(init) : undefined;

    if (ts.isArrayBindingPattern(decl.name)) {
      // `const [loading, setLoading] = useState(false)`
      const [first, second] = decl.name.elements;
      const stateHook = callee === 'useState' || callee === 'useReducer';
      const initial =
        stateHook && init && ts.isCallExpression(init) && init.arguments.length > 0
          ? literalValue(init.arguments[callee === 'useReducer' ? 1 : 0]!)
          : stateHook && init && ts.isCallExpression(init) && callee === 'useState'
            ? undefined
            : NOT_LITERAL;
      if (first && ts.isBindingElement(first) && ts.isIdentifier(first.name)) {
        scope.set(
          first.name.text,
          initial === NOT_LITERAL ? { kind: 'unknown', call: callee && `${callee}()` } : { kind: 'value', value: initial }
        );
      }
      if (stateHook && second && ts.isBindingElement(second) && ts.isIdentifier(second.name)) {
        scope.set(second.name.text, { kind: 'function' });
      }
      continue;
    }
    if (ts.isObjectBindingPattern(decl.name)) {
      // `const { theme } = useTheme()`
      for (const name of bindingNames(decl.name)) scope.set(name, { kind: 'unknown', call: callee && `${callee}()` });
      continue;
    }
    if (!ts.isIdentifier(decl.name)) continue;
    scope.set(decl.name.text, init ? originOf(init, scope) : { kind: 'value', value: undefined });
  }
}

function originOf(expr: ts.Expression, scope: Map<string, Origin>): Origin {
  const e = unwrap(expr);
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { kind: 'function' };
  if (ts.isIdentifier(e) && e.text !== 'undefined') return scope.get(e.text) ?? { kind: 'unknown' };
  if (ts.isCallExpression(e)) {
    const callee = calleeName(e);
    if (callee === 'useCallback') return { kind: 'function' };
    return { kind: 'unknown', call: callee && `${callee}()` };
  }
  const value = literalValue(e);
  return value === NOT_LITERAL ? { kind: 'unknown' } : { kind: 'value', value };
}

/** Literal values written in the source: primitives, and arrays/objects made only of them. */
function literalValue(expr: ts.Expression): unknown {
  const e = unwrap(expr);
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (e.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isIdentifier(e) && e.text === 'undefined') return undefined;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) {
    return -Number(e.operand.text);
  }
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isArrayLiteralExpression(e)) {
    const items = e.elements.map((el) => literalValue(el));
    return items.includes(NOT_LITERAL) ? NOT_LITERAL : items;
  }
  if (ts.isObjectLiteralExpression(e)) {
    const result: Record<string, unknown> = {};
    for (const prop of e.properties) {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) return NOT_LITERAL;
      const value = literalValue(prop.initializer);
      if (value === NOT_LITERAL) return NOT_LITERAL;
      result[prop.name.text] = value;
    }
    return result;
  }
  return NOT_LITERAL;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text; // React.useState
  return undefined;
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((el) => (ts.isBindingElement(el) ? bindingNames(el.name) : []));
}

function unwrap(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isTypeAssertionExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

function parse(file: string): ts.SourceFile | undefined {
  try {
    const text = fs.readFileSync(file, 'utf-8');
    const kind = /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  } catch {
    return undefined;
  }
}

function baseName(file: string): string {
  return file.split(/[\\/]/).pop() ?? file;
}
