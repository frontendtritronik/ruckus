import ts from 'typescript';
import type { FixtureModel, HookBindingModel } from '../model/component-model.js';
import type { DeclaredFixtures } from '../config/test-fixtures.js';
import { FixtureExpr } from './core/fixture-value.js';
import { linesOf } from './core/ast-utils.js';
import type { HookResultUsage } from './type-fixtures.js';

/**
 * Page hooks: project hooks that are none of the kinds the generator models (query, store,
 * context…), typically a "view-model" hook that hands a page everything it renders:
 * `const { theme, loading, goToLogin } = useExpiredLink()`. Whatever they call inside
 * (router, providers, data libraries) stays out of a unit test: the hook is mocked, and its
 * mock returns a resting value built from its return type — only the fields the component
 * reads, flags `false`, functions `vi.fn()`.
 */

export interface PageHookImport {
  /** Name the component calls (`useExpiredLink`, or the alias of `{ useA as useB }`). */
  localName: string;
  importedName: string;
  source: string;
  /** The hook's project file, when the mode may resolve it (absent for an alias in Intermediate). */
  moduleFile?: string;
}

/**
 * Builds the mock value for a hook whose result the component uses: Advanced from the
 * hook's return type, Intermediate from the hook's own `return { … }`.
 */
export type HookResultBuilder = (hook: PageHookImport, call: ts.CallExpression, usage: HookResultUsage) => FixtureModel;

export function analyzePageHooks(
  componentNode: ts.Node,
  hooks: PageHookImport[],
  resultOf: HookResultBuilder,
  declared: DeclaredFixtures = {},
  nextStep = 'use --mode advanced --type integration'
): HookBindingModel[] {
  const bindings: HookBindingModel[] = [];
  for (const hook of hooks) {
    const binding: HookBindingModel = { hookName: hook.localName, source: hook.source, kind: 'page' };
    if (hook.importedName !== hook.localName) binding.importedName = hook.importedName;
    const call = findHookCall(componentNode, hook.localName);
    const usage = call ? resultUsage(componentNode, call, binding) : undefined;
    if (call) binding.lines = linesOf(call);

    if (!usage) {
      binding.resultFixture = { value: undefined, source: 'type' }; // the result is not used
    } else {
      const key = hook.localName in declared ? hook.localName : hook.importedName in declared ? hook.importedName : undefined;
      binding.resultFixture =
        key !== undefined
          ? withCalledFields(declared[key], usage)
          : resultOf(hook, call!, usage);
      if (binding.resultFixture.unavailable) {
        binding.resultFixture.unavailable += binding.resultFixture.needsRealObject
          ? ` A ruckus.json fixture cannot stand in for it either (fixtures are plain JSON); ${nextStep}, where the hook runs for real.`
          : ` Declare its result in ruckus.json "fixtures" under "${hook.localName}", or ${nextStep}.`;
      }
    }
    bindings.push(binding);
  }
  return bindings;
}

function findHookCall(root: ts.Node, name: string): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/**
 * Which fields of the result the component uses, and how. Also records the names the result
 * is bound to (`assignedVar` / `destructuredProps`) so visibility checks can read the mock.
 * `undefined` when the result is not used at all (`useUserActivation()`).
 */
function resultUsage(
  root: ts.Node,
  call: ts.CallExpression,
  binding: HookBindingModel
): HookResultUsage | undefined {
  const parent = call.parent;
  if (ts.isExpressionStatement(parent)) return undefined;
  if (!ts.isVariableDeclaration(parent) || parent.initializer !== call) return { whole: true, fields: [] };

  if (ts.isObjectBindingPattern(parent.name)) {
    binding.destructuredProps = [];
    const fields: HookResultUsage['fields'] = [];
    for (const el of parent.name.elements) {
      if (el.dotDotDotToken) return { whole: true, fields: [] };
      const field = el.propertyName ? el.propertyName.getText() : el.name.getText();
      if (!ts.isIdentifier(el.name)) {
        fields.push({ field, use: 'member' }); // `{ form: { control } }`
        continue;
      }
      binding.destructuredProps.push(el.name.text);
      if (el.propertyName) binding.destructuredFields = { ...binding.destructuredFields, [el.name.text]: field };
      fields.push({ field, use: identifierUse(root, el.name) });
    }
    return { fields };
  }

  if (!ts.isIdentifier(parent.name)) return { whole: true, fields: [] };
  binding.assignedVar = parent.name.text;
  const fields = new Map<string, 'call' | 'member' | 'value'>();
  let wholeUse: 'call' | 'member' | 'value' | undefined;
  forEachReference(root, parent.name, (ref) => {
    const access = ref.parent;
    if (ts.isPropertyAccessExpression(access) && access.expression === ref) {
      const use = useOf(access);
      const prev = fields.get(access.name.text);
      fields.set(access.name.text, strongest(prev, use));
    } else {
      // `{debounced}` (value), `refresh()` (call), `{...vm}` / `vm[key]` (member)
      wholeUse = strongest(wholeUse, useOf(ref));
    }
  });
  if (wholeUse) return { whole: true, wholeUse: fields.size > 0 ? 'member' : wholeUse, name: parent.name.text, fields: [] };
  return { fields: [...fields].map(([field, use]) => ({ field, use })) };
}

function identifierUse(root: ts.Node, name: ts.Identifier): 'call' | 'member' | 'value' {
  let use: 'call' | 'member' | 'value' | undefined;
  forEachReference(root, name, (ref) => {
    use = strongest(use, useOf(ref));
  });
  return use ?? 'value';
}

/** `x()` → call, `x.y` / `x[0]` / `{...x}` → member, anything else → value. */
function useOf(expr: ts.Expression): 'call' | 'member' | 'value' {
  const parent = expr.parent;
  if (ts.isCallExpression(parent) && parent.expression === expr) return 'call';
  if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === expr) {
    return 'member';
  }
  if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isJsxSpreadAttribute(parent)) return 'member';
  return 'value';
}

const RANK = { value: 0, call: 1, member: 2 } as const;
function strongest(
  a: 'call' | 'member' | 'value' | undefined,
  b: 'call' | 'member' | 'value'
): 'call' | 'member' | 'value' {
  return a && RANK[a] >= RANK[b] ? a : b;
}

function forEachReference(root: ts.Node, decl: ts.Identifier, fn: (ref: ts.Identifier) => void): void {
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node !== decl && node.text === decl.text) {
      const p = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(p) && p.name === node) ||
        (ts.isPropertyAssignment(p) && p.name === node) ||
        (ts.isJsxAttribute(p) && p.name === node) ||
        (ts.isBindingElement(p) && p.propertyName === node);
      if (!isPropertyName) fn(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

/** A declared result: functions cannot be written in JSON, so called fields become `vi.fn()`. */
function withCalledFields(value: unknown, usage: HookResultUsage): FixtureModel {
  if (usage.whole || !value || typeof value !== 'object' || Array.isArray(value)) return { value, source: 'config' };
  const result: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const { field, use } of usage.fields) {
    if (use === 'call' && !(field in result)) result[field] = new FixtureExpr('vi.fn()');
  }
  return { value: result, source: 'config' };
}
