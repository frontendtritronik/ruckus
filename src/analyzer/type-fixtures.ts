import * as path from 'node:path';
import ts from 'typescript';
import type { DataConstraint, FixtureModel } from '../model/component-model.js';
import { FixtureExpr, satisfiesConstraints } from './core/fixture-value.js';
import { loadCompilerOptions } from './module-resolver.js';
import { FLAG_NAME } from './core/fixture-value.js';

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
    // `authProvider.forgotPassword`: a method of an exported object
    const [objectName, member] = exportName.split('.') as [string, string | undefined];
    const decl = findExported(sf, objectName);
    if (!decl) return { unavailable: `"${objectName}" is not declared in ${path.basename(moduleFile)}.` };
    // the declared type (`authProvider: CustomAuthProvider`), not the literal's inferred one
    const typed = ts.isVariableDeclaration(decl.parent) && decl.parent.type ? decl.parent.name : decl;
    let fnType = checker.getTypeAtLocation(member ? typed : decl);
    if (member) {
      const prop = fnType.getProperty(member);
      if (!prop) return { unavailable: `"${objectName}" has no method "${member}".` };
      fnType = checker.getTypeOfSymbolAtLocation(prop, decl);
    }
    const signature = fnType.getCallSignatures()[0];
    if (!signature) return { unavailable: `"${exportName}" is not a function.` };
    const resolved = checker.getAwaitedType(signature.getReturnType()) ?? signature.getReturnType();
    return this.fromType(checker, resolved, `what ${exportName} resolves to`, constraints);
  }

  /**
   * What a project hook returns, as the default of its unit-test mock: only the fields the
   * component reads, in a resting state (flags `false`, functions `vi.fn()`). Objects from
   * packages (a react-hook-form `UseFormReturn`, a DOM element) are refused: a sample object
   * cannot stand in for them.
   */
  hookResult(
    call: { file: string; start: number; end: number },
    exportName: string,
    usage: HookResultUsage
  ): FixtureModel {
    const checker = this.checker();
    const sf = this.sourceFile(call.file);
    if (!checker || !sf) return { unavailable: this.failed ?? `${path.basename(call.file)} is not part of the program.` };
    // The call in the component: generics are instantiated (`useDebounce(search)` → string)
    // and barrel re-exports (`@/hooks`) are resolved by the checker.
    const site = findCallAt(sf, call.start, call.end);
    const signature = site ? checker.getResolvedSignature(site) : undefined;
    if (!signature) return { unavailable: `the call to "${exportName}" could not be resolved.` };
    const type = signature.getReturnType();
    // An unresolved import (package not installed, broken path) types as `error`, not as any
    if ((type as { intrinsicName?: string }).intrinsicName === 'error') {
      return { unavailable: `the type of what ${exportName} returns could not be resolved (is its module installed?).` };
    }
    const label = `what ${exportName} returns`;
    const builder = new ValueBuilder(checker, { resting: true });
    const untyped = Boolean(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));

    if (usage.whole) {
      if (untyped && usage.wholeUse === 'call') return { value: new FixtureExpr('vi.fn()'), source: 'type' };
      if (untyped && usage.wholeUse === 'value') return { value: null, source: 'type' };
      if (untyped) return { unavailable: `the type of ${label} resolves to \`${checker.typeToString(type)}\`, and the component reads into the whole result.` };
      const built = builder.build(type, usage.name ?? '', 0, []);
      if ('fail' in built) return { unavailable: `in the type of ${label}, ${built.fail}`, ...(built.live ? { needsRealObject: true } : {}) };
      return { value: 'omit' in built ? undefined : built.value, source: 'type' };
    }

    const result: Record<string, unknown> = {};
    for (const { field, use } of usage.fields) {
      const prop = untyped ? undefined : checker.getPropertyOfType(type, field);
      if (!untyped && !prop) return { unavailable: `"${field}" is not part of ${label}.` };
      const propType = prop ? checker.getTypeOfSymbol(prop) : undefined;
      if (!propType || propType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
        // No type to go on: only what the component's own use makes safe
        if (use === 'call') result[field] = new FixtureExpr('vi.fn()');
        else if (use === 'value') result[field] = FLAG_NAME.test(field) ? false : null;
        else return { unavailable: `the type of "${field}" in ${label} is unknown, and the component reads its properties.` };
        continue;
      }
      const built = builder.build(propType, field, 1, []);
      if ('fail' in built) return { unavailable: `"${field}" in ${label}: ${built.fail}`, ...(built.live ? { needsRealObject: true } : {}) };
      if (!('omit' in built)) result[field] = built.value;
    }
    return { value: result, source: 'type' };
  }

  /**
   * A sample for one prop of a component, from the type of its props parameter
   * (`role: Role | null` → a Role object). Used for props the syntactic analysis cannot model.
   */
  propSample(param: { file: string; start: number; end: number }, propName: string): FixtureModel {
    const checker = this.checker();
    const sf = this.sourceFile(param.file);
    if (!checker || !sf) return { unavailable: this.failed ?? `${path.basename(param.file)} is not part of the program.` };
    const node = findNodeAt(sf, param.start, param.end);
    if (!node) return { unavailable: 'the props parameter could not be found.' };
    const propsType = checker.getTypeAtLocation(node);
    const prop = checker.getPropertyOfType(propsType, propName);
    if (!prop) return { unavailable: `"${propName}" is not part of the props type.` };
    const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(prop, node));
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { unavailable: `"${propName}" has no type.` };
    const built = new ValueBuilder(checker).build(type, propName, 1, []);
    if ('fail' in built) return { unavailable: built.fail };
    return 'omit' in built ? { unavailable: `"${propName}" has no value to build.` } : { value: built.value, source: 'type' };
  }

  /**
   * The primitive a prop's type reduces to, when the sample builder cannot use the type itself:
   * a generic path type (`FieldPath<TFieldValues>`) or a template literal is still a string.
   */
  propPrimitive(param: { file: string; start: number; end: number }, propName: string): 'string' | 'number' | 'boolean' | undefined {
    const checker = this.checker();
    const sf = this.sourceFile(param.file);
    const node = sf && findNodeAt(sf, param.start, param.end);
    if (!checker || !node) return undefined;
    const prop = checker.getPropertyOfType(checker.getTypeAtLocation(node), propName);
    if (!prop) return undefined;
    const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(prop, node));
    const base = checker.getBaseConstraintOfType(type) ?? type;
    const parts = base.isUnion() ? base.types : [base];
    if (parts.length === 0 || parts.some((t) => t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never))) return undefined;
    // Plain `string`/`number`/`boolean` only: any sample fits. A template literal
    // (`item-${string}`) or a literal union needs a value of its own shape.
    if (parts.every((t) => t.flags & ts.TypeFlags.String)) return 'string';
    if (parts.every((t) => t.flags & ts.TypeFlags.Number)) return 'number';
    if (parts.every((t) => t.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral))) return 'boolean';
    return undefined;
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

/** `live`: the failure is a package object with behavior, which no JSON value can stand in for. */
type Built = { value: unknown } | { fail: string; live?: true } | { omit: true };

/** How the component uses a hook's result: which fields, and whether it calls or reads into them. */
export interface HookResultUsage {
  /** The result is used as a whole (rendered, called, spread or passed on). */
  whole?: boolean;
  /** How a whole result is used: rendered/compared (`value`), called, or read into/spread (`member`). */
  wholeUse?: 'call' | 'member' | 'value';
  /** The variable a whole result is assigned to (`debounced`), for naming sample strings. */
  name?: string;
  fields: Array<{ field: string; use: 'call' | 'member' | 'value' }>;
}

interface BuildOptions {
  /** Mock defaults: booleans `false` (nothing loading, open or done), package objects refused. */
  resting?: boolean;
}

/** Untyped fields named like flags rest at `false` (`isOpen`, `loading`). */

const PACKAGE_FILE = /[\\/]node_modules[\\/]/;
/** TypeScript's own lib (`Record`, `Partial`, `Array`): plain shapes, buildable like project types. */
const TS_LIB_FILE = /[\\/]node_modules[\\/]typescript[\\/]lib[\\/]/;

class ValueBuilder {
  private readonly path: ts.Type[] = [];

  constructor(
    private readonly checker: ts.TypeChecker,
    private readonly options: BuildOptions = {}
  ) {}

  build(type: ts.Type, field: string, depth: number, constraints: DataConstraint[], optional = false): Built {
    const here = constraints.filter((c) => c.path.length === 0);
    const f = type.flags;

    if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { value: null }; // any value is type-correct
    if (this.options.resting && type.aliasSymbol?.getName() === 'ReactNode') return { value: null };
    if (f & ts.TypeFlags.StringLiteral) return { value: (type as ts.StringLiteralType).value };
    if (f & ts.TypeFlags.NumberLiteral) return { value: (type as ts.NumberLiteralType).value };
    if (f & ts.TypeFlags.BooleanLiteral) return { value: (type as unknown as { intrinsicName: string }).intrinsicName === 'true' };
    if (f & ts.TypeFlags.Boolean) {
      const forced = here.find((c) => typeof c.equals === 'boolean' || c.truthy !== undefined);
      if (forced) return { value: typeof forced.equals === 'boolean' ? forced.equals : forced.truthy };
      return { value: !this.options.resting };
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
      return { value: forced ? (typeof forced.equals === 'boolean' ? forced.equals : forced.truthy) : !this.options.resting };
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
    if (this.options.resting) {
      const typeName = (type.aliasSymbol ?? type.getSymbol())?.getName() ?? '';
      // React values a mock can stand in for: render nothing, hold no element
      if (/^(Element|ReactElement|ReactNode|ReactPortal|JSXElementConstructor)$/.test(typeName)) return { value: null };
      if (/^(RefObject|MutableRefObject)$/.test(typeName)) return { value: { current: null } };
    }
    // A package object with behavior (a form, a mutation, a DOM node) cannot be faked by a
    // sample: its methods would be vi.fn() returning undefined. Data-only shapes are fine.
    if (this.options.resting && type.getCallSignatures().length === 0 && fromPackage(type) && hasMethods(checker, type)) {
      return { fail: `\`${shortTypeName(checker, type)}\` is an object from a package, which a sample value cannot stand in for.`, live: true };
    }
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
        return { fail: `field "${key}": ${built.fail}`, ...(built.live ? { live: true as const } : {}) };
      }
      if ('omit' in built) continue;
      result[key] = built.value;
    }
    this.path.pop();
    return { value: result };
  }
}

/** Declared only in node_modules (a library type such as react-hook-form's UseFormReturn). */
function fromPackage(type: ts.Type): boolean {
  const symbol = type.aliasSymbol ?? type.getSymbol();
  const decls = symbol?.getDeclarations() ?? [];
  if (decls.length > 0) {
    return decls.every((d) => {
      const file = d.getSourceFile().fileName;
      return PACKAGE_FILE.test(file) && !TS_LIB_FILE.test(file);
    });
  }
  if (type.isIntersection()) return type.types.length > 0 && type.types.every(fromPackage);
  return false;
}

/** `UseFormReturn<…>` rather than the full expansion of a library type. */
function shortTypeName(checker: ts.TypeChecker, type: ts.Type): string {
  const name = type.aliasSymbol?.getName() ?? type.getSymbol()?.getName();
  if (name && !name.startsWith('__')) return type.aliasTypeArguments?.length ? `${name}<…>` : name;
  const text = checker.typeToString(type);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

function findCallAt(sf: ts.SourceFile, start: number, end: number): ts.CallExpression | undefined {
  let call: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (call || node.end < start || node.pos > end) return;
    if (ts.isCallExpression(node) && node.getStart(sf) === start && node.end === end) call = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return call;
}

function hasMethods(checker: ts.TypeChecker, type: ts.Type): boolean {
  return checker.getPropertiesOfType(type).some((prop) => {
    if (prop.flags & ts.SymbolFlags.Method) return true;
    const decl = prop.valueDeclaration ?? prop.declarations?.[0];
    const propType = decl ? checker.getTypeOfSymbolAtLocation(prop, decl) : checker.getTypeOfSymbol(prop);
    return checker.getNonNullableType(propType).getCallSignatures().length > 0;
  });
}

function findNodeAt(sf: ts.SourceFile, start: number, end: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (found || node.end < start || node.pos > end) return;
    if (node.getStart(sf) === start && node.end === end) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}
