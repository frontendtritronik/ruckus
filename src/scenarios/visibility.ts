import ts from 'typescript';
import type { ComponentModel, HookBindingModel } from '../model/component-model.js';
import type { GeneratedPropValue } from '../model/test-model.js';
import { OPAQUE, PARTIAL, UNKNOWN, literalValue, partialObject } from '../analyzer/core/literal-value.js';

export { UNKNOWN, partialObject };
type Value = unknown;

/**
 * Decides whether an element is on screen in a generated test, from its `visibleWhen`
 * condition (`isOpen`, `!(isLoading) && !(error)`, `status === 'mfa_challenge' && mfaPending`)
 * and the values the test controls: passed props, mocked hook results (unit) or real hooks
 * with pending requests (integration). Anything the test does not control is unknown, and
 * an element whose visibility is unknown is never assumed to be on screen.
 */

export type RenderEnv = Record<string, Value>;

export function isTruthy(value: Value): boolean {
  return value !== UNKNOWN && Boolean(value);
}

/** Evaluates a `visibleWhen` condition. Returns UNKNOWN when it cannot be decided. */
export function evaluateCondition(condition: string | undefined, env: RenderEnv): Value {
  if (!condition) return true;
  // `.map()` items render when the list has entries: "each of tasks as task" → (tasks && tasks.length > 0)
  const source = condition
    .replace(/each of ([\w$.?]+)(?: as [\w$]+)?/g, '($1 && $1.length > 0)')
    .replace(/each of [^&|()]+/g, '__each_of__');
  const sf = ts.createSourceFile('condition.ts', `(${source});`, ts.ScriptTarget.ES2022, true);
  const stmt = sf.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt) || (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) {
    return UNKNOWN;
  }
  return evaluate(stmt.expression, env);
}

function evaluate(node: ts.Expression, env: RenderEnv): Value {
  if (ts.isParenthesizedExpression(node)) return evaluate(node.expression, env);

  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const v = evaluate(node.operand, env);
    return v === UNKNOWN ? UNKNOWN : !v;
  }

  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = evaluate(node.left, env);
      if (left !== UNKNOWN && !left) return left;
      const right = evaluate(node.right, env);
      if (left === UNKNOWN) return right !== UNKNOWN && !right ? right : UNKNOWN;
      return right;
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      const left = evaluate(node.left, env);
      const leftDecides =
        op === ts.SyntaxKind.BarBarToken ? left !== UNKNOWN && Boolean(left) : left !== UNKNOWN && left != null;
      if (leftDecides) return left;
      const right = evaluate(node.right, env);
      if (left === UNKNOWN) {
        return op === ts.SyntaxKind.BarBarToken && right !== UNKNOWN && right ? right : UNKNOWN;
      }
      return right;
    }
    const equality: Partial<Record<ts.SyntaxKind, (a: Value, b: Value) => boolean>> = {
      [ts.SyntaxKind.EqualsEqualsEqualsToken]: (a, b) => a === b,
      [ts.SyntaxKind.ExclamationEqualsEqualsToken]: (a, b) => a !== b,
      // eslint-disable-next-line eqeqeq
      [ts.SyntaxKind.EqualsEqualsToken]: (a, b) => a == b,
      // eslint-disable-next-line eqeqeq
      [ts.SyntaxKind.ExclamationEqualsToken]: (a, b) => a != b,
      [ts.SyntaxKind.GreaterThanToken]: (a, b) => (a as number) > (b as number),
      [ts.SyntaxKind.GreaterThanEqualsToken]: (a, b) => (a as number) >= (b as number),
      [ts.SyntaxKind.LessThanToken]: (a, b) => (a as number) < (b as number),
      [ts.SyntaxKind.LessThanEqualsToken]: (a, b) => (a as number) <= (b as number),
    };
    const compare = equality[op];
    if (compare) {
      const left = evaluate(node.left, env);
      const right = evaluate(node.right, env);
      if (left === UNKNOWN || right === UNKNOWN || left === OPAQUE || right === OPAQUE) return UNKNOWN;
      return compare(left, right);
    }
    return UNKNOWN;
  }

  if (ts.isConditionalExpression(node)) {
    const cond = evaluate(node.condition, env);
    if (cond === UNKNOWN || cond === OPAQUE) return cond === OPAQUE ? evaluate(node.whenTrue, env) : UNKNOWN;
    return evaluate(cond ? node.whenTrue : node.whenFalse, env);
  }

  // `${count} items left`: only when every part is a known string or number
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const v = evaluate(span.expression, env);
      if (typeof v !== 'string' && typeof v !== 'number') return UNKNOWN;
      text += String(v) + span.literal.text;
    }
    return text;
  }

  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    if (ts.isIdentifier(node) && node.text === 'undefined') return undefined;
    return lookup(node.getText().replace(/\?\./g, '.').replace(/!/g, ''), env);
  }

  return literalValue(node);
}

function lookup(path: string, env: RenderEnv): Value {
  const [root, ...rest] = path.split('.');
  if (!root || !(root in env)) return UNKNOWN;
  let value: Value = env[root];
  for (const key of rest) {
    if (value === UNKNOWN || value === OPAQUE) return UNKNOWN;
    if (value === null || value === undefined) return UNKNOWN; // would throw at runtime
    if (Array.isArray(value)) {
      value = key === 'length' ? value.length : UNKNOWN;
      continue;
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, Value>;
      if (key in obj) value = obj[key];
      else value = PARTIAL.has(obj) ? UNKNOWN : undefined;
      continue;
    }
    if (typeof value === 'string' && key === 'length') {
      value = value.length;
      continue;
    }
    return UNKNOWN;
  }
  return value;
}

export function parseExpression(text: string): Value {
  const sf = ts.createSourceFile('value.ts', `(${text});`, ts.ScriptTarget.ES2022, true);
  const stmt = sf.statements[0];
  return stmt && ts.isExpressionStatement(stmt) ? literalValue(stmt.expression) : UNKNOWN;
}

/** Props passed in a scenario: known values; props the scenario leaves out are undefined. */
export function propsEnv(component: ComponentModel, provided: GeneratedPropValue[]): RenderEnv {
  const env: RenderEnv = {};
  for (const prop of component.props) {
    const given = provided.find((p) => p.name === prop.name);
    if (!given) {
      env[prop.name] = undefined;
      continue;
    }
    const value = given.isMockFn ? OPAQUE : parseExpression(given.expression);
    env[prop.name] = value === UNKNOWN ? OPAQUE : value; // an identifier holding a sample value
  }
  return env;
}

/** Binds hook results to the names the component reads them through. */
function bindHookResult(
  env: RenderEnv,
  binding: HookBindingModel,
  result: Value,
  applySelector = false
): void {
  if (binding.assignedVar) {
    // A real store applies `(s) => s.field`; a mocked hook ignores its selector
    env[binding.assignedVar] =
      applySelector && binding.selectorField ? fieldOf(result, binding.selectorField) : result;
  }
  for (const local of binding.destructuredProps ?? []) {
    const field = binding.destructuredFields?.[local] ?? local;
    if (result === UNKNOWN || result === OPAQUE || result === null || typeof result !== 'object') {
      env[local] = UNKNOWN;
      continue;
    }
    env[local] = fieldOf(result, field);
  }
}

function fieldOf(result: Value, field: string): Value {
  if (result === UNKNOWN || result === OPAQUE || result === null || typeof result !== 'object') return UNKNOWN;
  const obj = result as Record<string, Value>;
  return field in obj ? obj[field] : PARTIAL.has(obj) ? UNKNOWN : undefined;
}

/** Unit tests: every hook returns exactly its mocked default. */
export function unitHookEnv(
  bindings: HookBindingModel[],
  defaultFor: (binding: HookBindingModel) => string | undefined
): RenderEnv {
  const env: RenderEnv = {};
  for (const binding of bindings) {
    const expr = defaultFor(binding);
    bindHookResult(env, binding, expr ? parseExpression(expr) : UNKNOWN);
  }
  return env;
}

/** Integration tests: queries are pending on mount, mutations idle, stores at their initial state. */
export function integrationHookEnv(bindings: HookBindingModel[]): RenderEnv {
  const env: RenderEnv = {};
  for (const binding of bindings) {
    let result: Value = UNKNOWN;
    if (binding.kind === 'query') {
      result = partialObject({
        data: undefined,
        error: null,
        isLoading: true,
        isPending: true,
        isFetching: true,
        isError: false,
        isSuccess: false,
        status: 'pending',
      });
    } else if (binding.kind === 'mutation') {
      result = partialObject({
        data: undefined,
        error: null,
        isPending: false,
        isError: false,
        isSuccess: false,
        isIdle: true,
        status: 'idle',
      });
    } else if ((binding.kind === 'store' || binding.kind === 'session') && binding.integration?.initialState) {
      result = partialObject(binding.integration.initialState);
    } else if (binding.kind === 'i18n') {
      result = partialObject({ t: OPAQUE, i18n: OPAQUE });
    }
    bindHookResult(env, binding, result, true);
  }
  return env;
}

/** A copy of the component whose visibility checks also see the given hook values. */
export function withRenderEnv(component: ComponentModel, env: RenderEnv): ComponentModel {
  return { ...component, renderEnv: { ...(component.renderEnv ?? {}), ...env } };
}

/** Whether an element rendered under `visibleWhen` is on screen for the given props. */
export function isVisible(
  visibleWhen: string | undefined,
  component: ComponentModel,
  providedProps: GeneratedPropValue[]
): boolean {
  if (!visibleWhen) return true;
  const env = { ...(component.renderEnv ?? {}), ...propsEnv(component, providedProps) };
  return isTruthy(evaluateCondition(visibleWhen, env));
}

/**
 * The always-present heading to assert first: the first static heading that is on screen
 * with the test's values. When headings exist but none is, the first one's condition is
 * returned so the planner can report the scenario as skipped.
 */
export function pickVisibleHeading(
  component: ComponentModel,
  providedProps: GeneratedPropValue[]
): { text?: string; hiddenBy?: { text: string; condition: string } } {
  const headings = component.elements.filter(
    (el) => el.role === 'heading' && el.textContent && !el.boundProp && !el.boundState
  );
  const visible = headings.find((el) => isVisible(el.visibleWhen, component, providedProps));
  if (visible) return { text: visible.textContent };
  const first = headings[0];
  return first?.textContent && first.visibleWhen
    ? { hiddenBy: { text: first.textContent, condition: first.visibleWhen } }
    : {};
}

/** The env with one hook's result replaced (a scenario's mock override, or a resolved request). */
export function withHookResult(env: RenderEnv, binding: HookBindingModel, result: Value, applySelector = false): RenderEnv {
  const next = { ...env };
  bindHookResult(next, binding, result, applySelector);
  return next;
}

/** A query result in a given state; `data` as the visibility checks should see it. */
export function queryResult(state: 'loading' | 'success' | 'error', data?: Value): Record<string, Value> {
  return {
    data: state === 'success' ? data : undefined,
    error: state === 'error' ? OPAQUE : null,
    isLoading: state === 'loading',
    isPending: state === 'loading',
    isFetching: state === 'loading',
    isError: state === 'error',
    isSuccess: state === 'success',
    status: state === 'loading' ? 'pending' : state,
    refetch: OPAQUE,
  };
}

/** A mutation result, idle or settled with data. */
export function mutationResult(state: 'idle' | 'success', data?: Value): Record<string, Value> {
  return {
    data: state === 'success' ? data : undefined,
    error: null,
    isPending: false,
    isError: false,
    isIdle: state === 'idle',
    isSuccess: state === 'success',
    status: state,
    mutate: OPAQUE,
    mutateAsync: OPAQUE,
    reset: OPAQUE,
  };
}

/** Tri-state: true/false when decided, UNKNOWN otherwise. */
export function decide(condition: string | undefined, env: RenderEnv): boolean | typeof UNKNOWN {
  const v = evaluateCondition(condition, env);
  return v === UNKNOWN ? UNKNOWN : Boolean(v);
}

export interface DataAssertion {
  kind: 'heading' | 'text' | 'value';
  target: string;
}

/**
 * What a test can check once data has arrived: static text that is on screen with `after`
 * but certainly not with `before` (e.g. the "Security Settings" heading behind a guard),
 * and the text of elements that show a data field (`<p>{profile.name}</p>`).
 */
export function dataAssertions(
  component: ComponentModel,
  providedProps: GeneratedPropValue[],
  after: RenderEnv,
  before: RenderEnv,
  options: { boundValues: boolean } = { boundValues: true }
): DataAssertion[] {
  const props = propsEnv(component, providedProps);
  const afterEnv = { ...after, ...props };
  const beforeEnv = { ...before, ...props };
  const out: DataAssertion[] = [];
  const seen = new Set<string>();
  const push = (a: DataAssertion) => {
    if (seen.has(a.target)) return;
    seen.add(a.target);
    out.push(a);
  };
  for (const el of component.elements) {
    if (decide(el.visibleWhen, afterEnv) !== true) continue;
    if (el.boundExpression && options.boundValues) {
      const env = { ...afterEnv };
      if (el.listItem) {
        const list = evaluateCondition(el.listItem.source, env);
        env[el.listItem.itemVar] = Array.isArray(list) && list.length > 0 ? list[0] : UNKNOWN;
      }
      const value = evaluateCondition(el.boundExpression, env);
      if ((typeof value === 'string' && value.trim()) || typeof value === 'number') {
        // Only text the data brings: a label that reads the same before (e.g. the idle
        // "Sign In" of `{isPending ? 'Signing in...' : 'Sign In'}`) proves nothing
        const shownBefore =
          decide(el.visibleWhen, beforeEnv) === true &&
          !el.listItem &&
          evaluateCondition(el.boundExpression, { ...beforeEnv }) === value;
        if (!shownBefore) push({ kind: 'value', target: String(value) });
      }
      continue;
    }
    if (!el.textContent || el.boundProp || el.boundState || el.boundExpression || el.mixedText) continue;
    if (el.role !== 'heading' && el.role !== 'paragraph' && el.role !== 'button') continue;
    if (decide(el.visibleWhen, beforeEnv) !== false) continue;
    push({ kind: el.role === 'heading' ? 'heading' : 'text', target: el.textContent });
  }
  return out.slice(0, 6);
}

/** A heading skipped in the default state but checked by a data scenario is not a gap. */
export function dropCoveredSkips<T extends { title: string }>(
  skipped: T[],
  scenarios: Array<{ assertions: Array<{ kind: string; target: string }> }>
): T[] {
  const headings = new Set(
    scenarios.flatMap((s) => s.assertions.filter((a) => a.kind.endsWith('visible-heading')).map((a) => a.target))
  );
  return skipped.filter((s) => {
    const m = /^renders (.+) heading$/.exec(s.title);
    return !(m && headings.has(m[1]!));
  });
}
