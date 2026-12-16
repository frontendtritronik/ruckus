import * as path from 'node:path';
import ts from 'typescript';
import type { DataConstraint, FixtureModel } from '../model/component-model.js';
import { FixtureExpr, satisfiesConstraints } from './core/fixture-value.js';
import { loadCompilerOptions } from './module-resolver.js';

/**
 * Data fixtures built from TypeScript types (Advanced success, empty and navigation
 * scenarios). A fixture is a deterministic, type-correct sample of what a request or hook
 * returns: `Promise<{ name: string; tasks: Task[] }>` → `{ name: "Test name", tasks: [{…}] }`.
 *
 * Types come from a TypeScript program rooted at the component, so project types are
 * resolved across files and tsconfig aliases. Hook results are typed from the hook's own
 * `queryFn` / `select` / `mutationFn`, not from TanStack Query's generics, so they resolve
 * even when the package's types are not installed.
 */

const SERVER_STATE_HOOKS = new Set([
  'useQuery',
  'useSuspenseQuery',
  'useInfiniteQuery',
  'useSuspenseInfiniteQuery',
  'useMutation',
]);

const SAMPLE_DATE = "new Date('2024-01-01T00:00:00.000Z')";
const MAX_DEPTH = 8;

export class TypeFixtures {
  private program?: ts.Program;
  private failed?: string;

  constructor(private readonly rootFile: string) {}

  private checker(): ts.TypeChecker | undefined {
    if (this.failed) return undefined;
    if (!this.program) {
      try {
        const options: ts.CompilerOptions = {
          ...loadCompilerOptions(path.dirname(this.rootFile)),
          noEmit: true,
          skipLibCheck: true,
          allowJs: true,
          incremental: false,
          composite: false,
          tsBuildInfoFile: undefined,
        };
        if (!options.moduleResolution) {
          options.moduleResolution = ts.ModuleResolutionKind.Bundler;
          options.module = ts.ModuleKind.ESNext;
        }
        if (options.jsx === undefined) options.jsx = ts.JsxEmit.ReactJSX;
        this.program = ts.createProgram({ rootNames: [this.rootFile], options });
      } catch (error) {
        this.failed = `the TypeScript program could not be created (${(error as Error).message}).`;
        return undefined;
      }
    }
    return this.program.getTypeChecker();
  }

  private sourceFile(file: string): ts.SourceFile | undefined {
    this.checker();
    return this.program?.getSourceFile(file) ?? this.program?.getSourceFile(file.replace(/\\/g, '/'));
  }

  /** What `await fn()` resolves to, for an exported request function (`getProfile`). */
  functionResult(moduleFile: string, exportName: string, constraints: DataConstraint[] = []): FixtureModel {
    const checker = this.checker();
    const sf = this.sourceFile(moduleFile);
    if (!checker || !sf) return { unavailable: this.failed ?? `${path.basename(moduleFile)} is not part of the program.` };
    const decl = findExported(sf, exportName);
    if (!decl) return { unavailable: `"${exportName}" is not declared in ${path.basename(moduleFile)}.` };
    const signature = checker.getTypeAtLocation(decl).getCallSignatures()[0];
    if (!signature) return { unavailable: `"${exportName}" is not a function.` };
    const resolved = checker.getAwaitedType(signature.getReturnType()) ?? signature.getReturnType();
    return this.fromType(checker, resolved, `what ${exportName} resolves to`, constraints);
  }

  /** The `data` a custom query/mutation hook returns, from its useQuery/useMutation options. */
  hookData(moduleFile: string, hookName: string, constraints: DataConstraint[] = []): FixtureModel {
    const checker = this.checker();
    const sf = this.sourceFile(moduleFile);
    if (!checker || !sf) return { unavailable: this.failed ?? `${path.basename(moduleFile)} is not part of the program.` };
    const decl = findExported(sf, hookName);
    const call = decl && findServerStateCall(decl);
    if (!call) return { unavailable: `no useQuery/useMutation call was found in "${hookName}".` };
    return this.callData(checker, call, `the data ${hookName} returns`, constraints);
  }

  /** The `data` of a useQuery/useMutation call written in the component itself. */
  callDataAt(file: string, start: number, end: number, label: string, constraints: DataConstraint[] = []): FixtureModel {
    const checker = this.checker();
    const sf = this.sourceFile(file);
    if (!checker || !sf) return { unavailable: this.failed ?? `${path.basename(file)} is not part of the program.` };
    let call: ts.CallExpression | undefined;
    const visit = (node: ts.Node): void => {
      if (call || node.end < start || node.pos > end) return;
      if (ts.isCallExpression(node) && node.getStart(sf) === start && node.end === end) call = node;
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (!call) return { unavailable: `the ${label} call could not be located.` };
    return this.callData(checker, call, `the data ${label} returns`, constraints);
  }

  private callData(
    checker: ts.TypeChecker,
    call: ts.CallExpression,
    label: string,
    constraints: DataConstraint[]
  ): FixtureModel {
    const options = call.arguments[0];
    if (!options || !ts.isObjectLiteralExpression(options)) {
      return { unavailable: `${label}: the hook's options are not an object literal.` };
    }
    const select = optionValue(options, 'select');
    const fn = select ?? optionValue(options, 'queryFn') ?? optionValue(options, 'mutationFn');
    if (!fn) return { unavailable: `${label}: no queryFn, mutationFn or select was found.` };
    const signature = checker.getTypeAtLocation(fn).getCallSignatures()[0];
    if (!signature) return { unavailable: `${label}: its ${select ? 'select' : 'request'} function has no call signature.` };
    let type = signature.getReturnType();
    if (!select) type = checker.getAwaitedType(type) ?? type;
    return this.fromType(checker, type, label, constraints);
  }

  private fromType(checker: ts.TypeChecker, type: ts.Type, label: string, constraints: DataConstraint[]): FixtureModel {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) {
      return { unavailable: `the type of ${label} resolves to \`${checker.typeToString(type)}\`.` };
    }
    const builder = new ValueBuilder(checker);
    const built = builder.build(type, '', 0, constraints);
    if ('fail' in built) return { unavailable: `in the type of ${label}, ${built.fail}` };
    const value = 'omit' in built ? undefined : built.value;
    if (!satisfiesConstraints(value, constraints)) {
      return { unavailable: `${label}: no value of type \`${checker.typeToString(type)}\` satisfies the conditions checked before the call.` };
    }
    const nonNullable = !isNullable(type);
    return { value, source: 'type', nonNullable };
  }
}

function isNullable(type: ts.Type): boolean {
  const parts = type.isUnion() ? type.types : [type];
  return parts.some((t) => t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void));
}

function optionValue(options: ts.ObjectLiteralExpression, name: string): ts.Node | undefined {
  for (const prop of options.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText() === name) return prop.initializer;
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) return prop.name;
    if (ts.isMethodDeclaration(prop) && prop.name.getText() === name) return prop;
  }
  return undefined;
}

function hasExport(node: ts.Node): boolean {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

/** The exported function (declaration, or a variable's initializer) named `name`. */
function findExported(sf: ts.SourceFile, name: string): ts.Node | undefined {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name && hasExport(stmt)) return stmt;
    if (ts.isVariableStatement(stmt) && hasExport(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) return decl.initializer;
      }
    }
  }
  return undefined;
}

function findServerStateCall(scope: ts.Node): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && SERVER_STATE_HOOKS.has(node.expression.getText())) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return found;
}

/** `tasks` → `task`, for naming the sample strings of list items. */
function singular(field: string): string {
  if (/ies$/.test(field)) return field.replace(/ies$/, 'y');
  if (/[^s]s$/.test(field)) return field.slice(0, -1);
  return field;
}

/** Deterministic, readable sample strings: "Test name", "test@example.com". */
export function sampleString(field: string): string {
  const name = field || 'value';
  if (/e-?mail/i.test(name)) return 'test@example.com';
  if (/(url|href|link|avatar|image|photo|src)$/i.test(name)) return 'https://example.com/test';
  if (/(date|At|time|timestamp)$/.test(name)) return '2024-01-01T00:00:00.000Z';
  if (/^id$|Id$|_id$/.test(name)) return `${name}-1`;
  if (/(token|secret|key)$/i.test(name)) return `test-${name.toLowerCase()}`;
  return `Test ${name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}`;
}

type Built = { value: unknown } | { fail: string } | { omit: true };

class ValueBuilder {
  private readonly path: ts.Type[] = [];

  constructor(private readonly checker: ts.TypeChecker) {}

  build(type: ts.Type, field: string, depth: number, constraints: DataConstraint[], optional = false): Built {
    const here = constraints.filter((c) => c.path.length === 0);
    const f = type.flags;

    if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { value: null }; // any value is type-correct
    if (f & ts.TypeFlags.StringLiteral) return { value: (type as ts.StringLiteralType).value };
    if (f & ts.TypeFlags.NumberLiteral) return { value: (type as ts.NumberLiteralType).value };
    if (f & ts.TypeFlags.BooleanLiteral) return { value: (type as unknown as { intrinsicName: string }).intrinsicName === 'true' };
    if (f & ts.TypeFlags.Boolean) {
      const forced = here.find((c) => typeof c.equals === 'boolean' || c.truthy !== undefined);
      if (forced) return { value: typeof forced.equals === 'boolean' ? forced.equals : forced.truthy };
      return { value: true };
    }
    if (f & ts.TypeFlags.EnumLiteral && type.isUnion()) return this.build(type.types[0]!, field, depth, constraints);
    if (f & ts.TypeFlags.String) {
      const eq = here.find((c) => typeof c.equals === 'string');
      return { value: eq ? eq.equals : sampleString(field) };
    }
    if (f & ts.TypeFlags.Number) {
      const eq = here.find((c) => typeof c.equals === 'number');
      return { value: eq ? eq.equals : 1 };
    }
    if (f & ts.TypeFlags.BigInt) return { value: new FixtureExpr('1n') };
    if (f & ts.TypeFlags.Null) return { value: null };
    if (f & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return optional ? { omit: true } : { value: undefined };
    if (f & ts.TypeFlags.TemplateLiteral) return { fail: `\`${this.checker.typeToString(type)}\` is a template literal type.` };
    if (f & ts.TypeFlags.TypeParameter) return { fail: `\`${this.checker.typeToString(type)}\` is a generic type parameter.` };

    if (type.isUnion()) return this.buildUnion(type, field, depth, constraints, optional);
    if (type.isIntersection()) {
      const primitive = type.types.find((t) => t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike));
      if (primitive) return this.build(primitive, field, depth, constraints, optional); // branded string/number
    }
    if (f & ts.TypeFlags.Object || type.isIntersection()) return this.buildObject(type, field, depth, constraints, optional);
    return { fail: `\`${this.checker.typeToString(type)}\` is not supported.` };
  }

  private buildUnion(type: ts.UnionType, field: string, depth: number, constraints: DataConstraint[], optional: boolean): Built {
    const here = constraints.filter((c) => c.path.length === 0);
    const nested = constraints.filter((c) => c.path.length > 0);
    const isEmpty = (t: ts.Type) => Boolean(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void));
    let members = type.types.filter((t) => !isEmpty(t));
    // `boolean` inside a union is `true | false`
    if (members.length > 0 && members.every((t) => t.flags & ts.TypeFlags.BooleanLiteral)) {
      const forced = here.find((c) => typeof c.equals === 'boolean' || c.truthy !== undefined);
      return { value: forced ? (typeof forced.equals === 'boolean' ? forced.equals : forced.truthy) : true };
    }
    if (here.some((c) => c.truthy === false)) {
      const empty = type.types.find(isEmpty);
      if (empty) return { value: empty.flags & ts.TypeFlags.Null ? null : undefined };
    }
    if (members.length === 0) return optional ? { omit: true } : { value: type.types.some((t) => t.flags & ts.TypeFlags.Null) ? null : undefined };

    const eq = here.find((c) => c.equals !== undefined);
    if (eq) {
      const literal = members.find((t) => t.isLiteral() && t.value === eq.equals);
      if (literal) return { value: eq.equals };
    }
    const ne = here.find((c) => c.notEquals !== undefined);
    if (ne) members = members.filter((t) => !(t.isLiteral() && t.value === ne.notEquals));

    // Discriminated unions: the member whose fields can satisfy the conditions
    if (nested.length > 0) {
      const fits = members.filter((m) => nested.every((c) => this.memberAllows(m, c)));
      if (fits.length > 0) members = fits;
    }
    return this.build(members[0]!, field, depth, constraints, optional);
  }

  /** Whether a union member's field (`kind: 'authenticated'`) can hold the constrained value. */
  private memberAllows(member: ts.Type, c: DataConstraint): boolean {
    let current: ts.Type | undefined = member;
    for (const key of c.path) {
      const prop = current && this.checker.getPropertyOfType(current, key);
      if (!prop) return c.truthy === false;
      current = this.checker.getTypeOfSymbol(prop);
    }
    if (!current) return false;
    const parts = current.isUnion() ? current.types : [current];
    if (c.equals !== undefined) {
      return parts.some((t) => (t.isLiteral() ? t.value === c.equals : this.widens(t, c.equals)));
    }
    if (c.notEquals !== undefined) return parts.some((t) => !(t.isLiteral() && t.value === c.notEquals));
    if (c.truthy === true) return parts.some((t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
    return true;
  }

  private widens(t: ts.Type, value: unknown): boolean {
    if (typeof value === 'string') return Boolean(t.flags & ts.TypeFlags.String);
    if (typeof value === 'number') return Boolean(t.flags & ts.TypeFlags.Number);
    if (typeof value === 'boolean') return Boolean(t.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral));
    return false;
  }

  private buildObject(type: ts.Type, field: string, depth: number, constraints: DataConstraint[], optional: boolean): Built {
    const checker = this.checker;
    const name = type.getSymbol()?.getName();
    if (name === 'Date') return { value: new FixtureExpr(SAMPLE_DATE) };
    if (name === 'Map' || name === 'ReadonlyMap') return { value: new FixtureExpr('new Map()') };
    if (name === 'Set' || name === 'ReadonlySet') return { value: new FixtureExpr('new Set()') };
    if (name === 'Promise') return { fail: `\`${checker.typeToString(type)}\` is a promise inside the data.` };

    const recursive = this.path.includes(type) || depth > MAX_DEPTH;

    if (checker.isArrayType(type)) {
      if (recursive) return { value: [] };
      const element = checker.getTypeArguments(type as ts.TypeReference)[0];
      // `never[]` (e.g. `async () => []`) only holds the empty list
      if (!element || element.flags & ts.TypeFlags.Never) return { value: [] };
      this.path.push(type);
      const item = this.build(element, singular(field), depth + 1, []);
      this.path.pop();
      if ('fail' in item) return item;
      return { value: 'omit' in item ? [] : [item.value] };
    }
    if (checker.isTupleType(type)) {
      const values: unknown[] = [];
      for (const el of checker.getTypeArguments(type as ts.TypeReference)) {
        const item = this.build(el, field, depth + 1, []);
        if ('fail' in item) return item;
        values.push('omit' in item ? undefined : item.value);
      }
      return { value: values };
    }

    const props = checker.getPropertiesOfType(type);
    if (props.length === 0 && type.getCallSignatures().length > 0) return { value: new FixtureExpr('vi.fn()') };
    if (recursive) {
      if (optional) return { omit: true };
      return { fail: `\`${checker.typeToString(type)}\` refers to itself.` };
    }

    this.path.push(type);
    const result: Record<string, unknown> = {};
    for (const prop of props) {
      const key = prop.getName();
      const propType = checker.getTypeOfSymbol(prop);
      const isOptional = Boolean(prop.flags & ts.SymbolFlags.Optional);
      if (prop.flags & ts.SymbolFlags.Method || (propType.getCallSignatures().length > 0 && checker.getPropertiesOfType(propType).length === 0)) {
        result[key] = new FixtureExpr('vi.fn()');
        continue;
      }
      const sub = constraints
        .filter((c) => c.path[0] === key)
        .map((c) => ({ ...c, path: c.path.slice(1) }));
      const built = this.build(propType, key, depth + 1, sub, isOptional);
      if ('fail' in built) {
        this.path.pop();
        return { fail: `field "${key}": ${built.fail}` };
      }
      if ('omit' in built) continue;
      result[key] = built.value;
    }
    this.path.pop();
    return { value: result };
  }
}
