import ts from 'typescript';
import type { DataConstraint, HookBindingModel, NavigationModel } from '../model/component-model.js';
import { extractDirectText, linesOf, type ComponentFunction } from './core/ast-utils.js';
import { OPAQUE, UNKNOWN, literalValue } from './core/literal-value.js';
import { fixtureCode } from './core/fixture-value.js';

/**
 * Finds `navigate(...)` calls (the function `useNavigate()` returns) and what leads to them:
 *
 *   form submit → handleSubmit → loginMutation.mutate(vars, { onSuccess: (data) => {
 *     if (data.kind === 'authenticated') navigate({ to: '/' }) } })
 *
 * becomes: start = submit, afterMutation = useLoginMutation via onSuccess with the
 * constraint data.kind === 'authenticated', expected args `{ to: "/" }`.
 */

const NAVIGATE_HOOKS = new Set(['useNavigate']);

export function analyzeNavigations(
  componentNode: ComponentFunction,
  bindings: HookBindingModel[]
): NavigationModel[] {
  const navigateVars = new Map<string, string>();
  const mutationVars = new Map<string, { hookName: string; member?: string }>();
  for (const b of bindings) {
    if (b.kind === 'router' && NAVIGATE_HOOKS.has(b.hookName) && b.assignedVar) navigateVars.set(b.assignedVar, b.hookName);
    if (b.kind === 'mutation') {
      if (b.assignedVar) mutationVars.set(b.assignedVar, { hookName: b.hookName });
      for (const local of b.destructuredProps ?? []) {
        const field = b.destructuredFields?.[local] ?? local;
        if (field === 'mutate' || field === 'mutateAsync') mutationVars.set(local, { hookName: b.hookName, member: field });
      }
    }
  }
  if (navigateVars.size === 0 || !componentNode.body) return [];

  const calls: ts.CallExpression[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && navigateVars.has(node.expression.text)) {
      calls.push(node);
    }
    ts.forEachChild(node, collect);
  };
  collect(componentNode.body);

  return calls.map((call) => describeCall(call, navigateVars, mutationVars, componentNode));
}

function describeCall(
  call: ts.CallExpression,
  navigateVars: Map<string, string>,
  mutationVars: Map<string, { hookName: string; member?: string }>,
  componentNode: ComponentFunction
): NavigationModel {
  const navigateVar = (call.expression as ts.Identifier).text;
  const nav: NavigationModel = {
    callText: call.getText().replace(/\s+/g, ' '),
    navigateVar,
    routerHook: navigateVars.get(navigateVar)!,
    conditions: [],
    lines: linesOf(call),
  };
  const { matchers, targetPath } = expectedArguments(call);
  nav.expectedArgs = matchers;
  if (targetPath) nav.targetPath = targetPath;

  // Conditions between the call and the function it is in
  let fn = enclosingFunction(call, nav.conditions);
  if (!fn) {
    nav.unsupported = 'it runs while the component renders, not in response to an event.';
    return nav;
  }

  // 1. mutate(vars, { onSuccess: (data) => … navigate(…) })
  const onSuccess = mutateOnSuccess(fn, mutationVars);
  if (onSuccess) {
    const dataParam = fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : undefined;
    const split = splitConditions(nav.conditions, dataParam);
    if (split.unsupported) {
      nav.unsupported = split.unsupported;
      return nav;
    }
    nav.conditions = split.scope;
    nav.afterMutation = { hookName: onSuccess.hookName, via: 'onSuccess', constraints: split.constraints };
    fn = enclosingFunction(onSuccess.mutateCall, nav.conditions);
    if (!fn) {
      nav.unsupported = 'the mutation is started while the component renders.';
      return nav;
    }
  } else {
    // 2. const result = await loginMutation.mutateAsync(vars); … navigate(…)
    const awaited = awaitedMutateAsync(fn, call, mutationVars);
    if (awaited) {
      const split = splitConditions(nav.conditions, awaited.resultVar);
      if (split.unsupported) {
        nav.unsupported = split.unsupported;
        return nav;
      }
      nav.conditions = split.scope;
      nav.afterMutation = { hookName: awaited.hookName, via: 'mutateAsync', constraints: split.constraints };
    }
  }

  // What starts it: the form or button the handler is attached to
  const start = startOf(fn, componentNode);
  if ('unsupported' in start) nav.unsupported = start.unsupported;
  else nav.start = start.start;
  return nav;
}

/** `navigate('/tasks')`, `navigate({ to: '/', replace: true })` → matchers for toHaveBeenCalledWith. */
function expectedArguments(call: ts.CallExpression): { matchers: string[]; targetPath?: string } {
  let targetPath: string | undefined;
  const matchers = call.arguments.map((arg, index) => {
    const literal = literalValue(arg);
    if (literal !== UNKNOWN && literal !== OPAQUE && !containsUnknown(literal)) {
      if (index === 0) targetPath = pathOf(literal);
      return fixtureCode(literal);
    }
    if (ts.isObjectLiteralExpression(arg)) {
      const known: string[] = [];
      for (const prop of arg.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const value = literalValue(prop.initializer);
        if (value === UNKNOWN || value === OPAQUE || containsUnknown(value)) continue;
        known.push(`${prop.name.getText()}: ${fixtureCode(value)}`);
        if (index === 0 && prop.name.getText() === 'to' && typeof value === 'string') targetPath = pathOf({ to: value });
      }
      return known.length > 0 ? `expect.objectContaining({ ${known.join(', ')} })` : 'expect.anything()';
    }
    return 'expect.anything()';
  });
  // A path with params (`/tasks/$id`, `/tasks/:id`) is not the pathname the router ends on
  const hasParams = call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0]) &&
    call.arguments[0].properties.some((p) => p.name?.getText() === 'params');
  return { matchers, targetPath: hasParams ? undefined : targetPath };
}

function containsUnknown(value: unknown): boolean {
  if (value === UNKNOWN || value === OPAQUE) return true;
  if (Array.isArray(value)) return value.some(containsUnknown);
  if (value && typeof value === 'object') return Object.values(value).some(containsUnknown);
  return false;
}

function pathOf(value: unknown): string | undefined {
  const raw = typeof value === 'string' ? value : value && typeof value === 'object' ? (value as { to?: unknown }).to : undefined;
  if (typeof raw !== 'string' || !raw.startsWith('/') || /[$:*?#]/.test(raw)) return undefined;
  return raw;
}

/**
 * The function containing `node`, collecting the conditions on the way: if/else branches,
 * ternaries, `&&`, and early-return guards before it (`if (!email) return`).
 */
function enclosingFunction(node: ts.Node, conditions: string[]): ts.SignatureDeclaration & { body?: ts.Node } | undefined {
  let current: ts.Node = node;
  while (current.parent) {
    const parent: ts.Node = current.parent;
    if (ts.isFunctionLike(parent)) return parent as ts.SignatureDeclaration & { body?: ts.Node };
    if (ts.isIfStatement(parent)) {
      if (current === parent.thenStatement) conditions.unshift(parent.expression.getText());
      else if (current === parent.elseStatement) conditions.unshift(`!(${parent.expression.getText()})`);
    } else if (ts.isConditionalExpression(parent)) {
      if (current === parent.whenTrue) conditions.unshift(parent.condition.getText());
      else if (current === parent.whenFalse) conditions.unshift(`!(${parent.condition.getText()})`);
    } else if (ts.isBinaryExpression(parent) && current === parent.right) {
      if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) conditions.unshift(parent.left.getText());
    } else if (ts.isBlock(parent)) {
      for (const stmt of parent.statements) {
        if (stmt === current) break;
        if (ts.isIfStatement(stmt) && !stmt.elseStatement && returnsOnly(stmt.thenStatement)) {
          conditions.unshift(`!(${stmt.expression.getText()})`);
        }
      }
    }
    current = parent;
  }
  return undefined;
}

function returnsOnly(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) return true;
  return ts.isBlock(stmt) && stmt.statements.length > 0 && ts.isReturnStatement(stmt.statements[stmt.statements.length - 1]!);
}

/** `fn` is the onSuccess callback passed to `x.mutate(vars, { onSuccess })`. */
function mutateOnSuccess(
  fn: ts.Node,
  mutationVars: Map<string, { hookName: string; member?: string }>
): { hookName: string; mutateCall: ts.CallExpression } | undefined {
  const prop = fn.parent;
  const isOnSuccess =
    (ts.isPropertyAssignment(prop) && prop.name.getText() === 'onSuccess') ||
    (ts.isMethodDeclaration(fn) && fn.name.getText() === 'onSuccess');
  if (!isOnSuccess) return undefined;
  const object = ts.isMethodDeclaration(fn) ? fn.parent : prop.parent;
  const call = object?.parent;
  if (!call || !ts.isCallExpression(call) || call.arguments[1] !== object) return undefined;
  const mutation = mutationCallee(call, mutationVars);
  return mutation ? { hookName: mutation, mutateCall: call } : undefined;
}

function mutationCallee(
  call: ts.CallExpression,
  mutationVars: Map<string, { hookName: string; member?: string }>
): string | undefined {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const owner = mutationVars.get(callee.expression.text);
    if (owner && !owner.member && (callee.name.text === 'mutate' || callee.name.text === 'mutateAsync')) return owner.hookName;
  }
  if (ts.isIdentifier(callee)) {
    const direct = mutationVars.get(callee.text);
    if (direct?.member) return direct.hookName;
  }
  return undefined;
}

/** `const result = await x.mutateAsync(vars)` earlier in the same function. */
function awaitedMutateAsync(
  fn: ts.Node,
  navigateCall: ts.CallExpression,
  mutationVars: Map<string, { hookName: string; member?: string }>
): { hookName: string; resultVar?: string } | undefined {
  let found: { hookName: string; resultVar?: string } | undefined;
  const visit = (node: ts.Node): void => {
    if (found || node.pos >= navigateCall.pos) return;
    if (ts.isAwaitExpression(node) && ts.isCallExpression(node.expression)) {
      const callee = node.expression.expression;
      const isAsync =
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'mutateAsync') ||
        (ts.isIdentifier(callee) && mutationVars.get(callee.text)?.member === 'mutateAsync');
      const hookName = isAsync ? mutationCallee(node.expression, mutationVars) : undefined;
      if (hookName) {
        const decl = node.parent;
        found = {
          hookName,
          resultVar: ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) ? decl.name.text : undefined,
        };
        return;
      }
    }
    if (node !== fn && ts.isFunctionLike(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/**
 * Conditions on the mutation result (`data.kind === 'authenticated'`) become constraints
 * the data fixture must meet; the rest are component-scope conditions.
 */
function splitConditions(
  conditions: string[],
  dataVar: string | undefined
): { constraints: DataConstraint[]; scope: string[]; unsupported?: string } {
  const constraints: DataConstraint[] = [];
  const scope: string[] = [];
  for (const text of conditions) {
    const expr = parse(text);
    const mentionsData = dataVar ? new RegExp(`\\b${dataVar}\\b`).test(text) : false;
    if (!mentionsData || !expr) {
      scope.push(text);
      continue;
    }
    const parsed = toConstraints(expr, dataVar!);
    if (!parsed) return { constraints, scope, unsupported: `the condition \`${text}\` on the result is not a simple field check.` };
    constraints.push(...parsed);
  }
  return { constraints, scope };
}

function parse(text: string): ts.Expression | undefined {
  const sf = ts.createSourceFile('c.ts', `(${text});`, ts.ScriptTarget.ES2022, true);
  const stmt = sf.statements[0];
  return stmt && ts.isExpressionStatement(stmt) ? stmt.expression : undefined;
}

function fieldPath(expr: ts.Expression, dataVar: string): string[] | undefined {
  const text = expr.getText().replace(/\?\./g, '.').replace(/!/g, '');
  const parts = text.split('.');
  if (parts[0] !== dataVar || parts.some((p) => !/^[\w$]+$/.test(p))) return undefined;
  return parts.slice(1);
}

function toConstraints(expr: ts.Expression, dataVar: string): DataConstraint[] | undefined {
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = toConstraints(expr.left, dataVar);
      const right = toConstraints(expr.right, dataVar);
      return left && right ? [...left, ...right] : undefined;
    }
    const equal = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
    const notEqual = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
    if (equal || notEqual) {
      let path = fieldPath(expr.left, dataVar);
      let valueNode = expr.right;
      if (!path) {
        path = fieldPath(expr.right, dataVar);
        valueNode = expr.left;
      }
      const value = literalValue(valueNode);
      if (!path || value === UNKNOWN || value === OPAQUE) return undefined;
      return [equal ? { path, equals: value } : { path, notEquals: value }];
    }
    return undefined;
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const path = fieldPath(expr.operand, dataVar);
    return path ? [{ path, truthy: false }] : undefined;
  }
  const path = fieldPath(expr, dataVar);
  return path ? [{ path, truthy: true }] : undefined;
}

type StartResult = { start: NonNullable<NavigationModel['start']> } | { unsupported: string };

/** The form submit or button click that runs `fn`. */
function startOf(fn: ts.Node, componentNode: ComponentFunction): StartResult {
  // Inline handler: <button onClick={() => navigate(…)}>
  const attr = fn.parent?.parent;
  if (attr && ts.isJsxExpression(fn.parent) && ts.isJsxAttribute(attr)) return fromAttribute(attr);

  if (isInsideEffect(fn)) return { unsupported: 'it runs in an effect, not in response to an event.' };

  // Named handler: const handleSubmit = (e) => { … } / function handleSubmit() { … }
  let name: string | undefined;
  if (ts.isFunctionDeclaration(fn) && fn.name) name = fn.name.text;
  else if (fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) name = fn.parent.name.text;
  if (!name) return { unsupported: 'the function that calls it is not attached to a form or button.' };

  const uses: ts.JsxAttribute[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      const e = node.initializer.expression;
      const refers =
        (ts.isIdentifier(e) && e.text === name) ||
        ((ts.isArrowFunction(e) || ts.isFunctionExpression(e)) && new RegExp(`\\b${name}\\s*\\(`).test(e.body.getText()));
      if (refers) uses.push(node);
    }
    ts.forEachChild(node, visit);
  };
  if (componentNode.body) visit(componentNode.body);
  if (uses.length === 0) return { unsupported: `"${name}" is not attached to a form or button.` };
  const results = uses.map(fromAttribute);
  return results.find((r) => 'start' in r) ?? results[0]!;
}

function fromAttribute(attr: ts.JsxAttribute): StartResult {
  const event = attr.name.getText();
  const opening = attr.parent.parent as ts.JsxOpeningLikeElement;
  const tag = opening.tagName.getText();
  if (/^[A-Z]/.test(tag)) {
    return { unsupported: `it is called by <${tag}> through its "${event}" prop.` };
  }
  if (event === 'onSubmit' && tag === 'form') return { start: { event: 'onSubmit' } };
  if (event === 'onClick' && tag === 'button' && ts.isJsxOpeningElement(opening)) {
    const element = opening.parent as ts.JsxElement;
    const text = extractDirectText(element.children);
    if (text) return { start: { event: 'onClick', buttonText: text } };
    return { unsupported: 'the button that starts it has no static text to find it by.' };
  }
  return { unsupported: `it is started by ${event} on <${tag}>, which the generator does not trigger.` };
}

function isInsideEffect(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isCallExpression(current) && /^(React\.)?use(Layout)?Effect$/.test(current.expression.getText())) return true;
    current = current.parent;
  }
  return false;
}
