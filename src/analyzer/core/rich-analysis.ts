import ts from 'typescript';
import type {
  AsyncFlowModel,
  ConditionModel,
  ElementModel,
  HookBindingModel,
  InteractionModel,
  ListRenderModel,
  PropModel,
  StateModel,
} from '../../model/component-model.js';
import type { Diagnostic } from '../../model/diagnostic.js';
import {
  LAYOUT_TAGS,
  branchMessageText,
  collectItemPropertyAccesses,
  extractBoundExpression,
  extractDirectText,
  extractRootJsxTag,
  getExprAttr,
  getStringAttr,
  hasBooleanAttr,
  inferStateType,
  inspectJsxBranch,
  mapTagToRole,
  type ComponentFunction,
} from './ast-utils.js';

/* -------------------------------------------------------------------------- */
/* State, effects and async flows                                              */
/* -------------------------------------------------------------------------- */

export interface StateAndAsyncResult {
  state: StateModel[];
  effects: string[];
  asyncFlows: AsyncFlowModel[];
  /** Context-related calls in source order (useContext, React.useContext, createContext, ...). */
  contextCalls: string[];
}

const CONTEXT_CALLEES = new Set([
  'useContext',
  'React.useContext',
  'createContext',
  'React.createContext',
]);

/**
 * One pre-order walk of the component body collecting `useState` pairs, `useEffect` calls,
 * and async flows: effects or `async` handlers that call an imported project function.
 * The flow order follows source order (planners use the first flow).
 */
export function analyzeStateAndAsync(
  fnNode: ComponentFunction,
  importedSpecifiers: Set<string>
): StateAndAsyncResult {
  const state: StateModel[] = [];
  const effects: string[] = [];
  const asyncFlows: AsyncFlowModel[] = [];
  const contextCalls: string[] = [];

  const findCalledDependency = (text: string): string | undefined =>
    Array.from(importedSpecifiers).find((spec) => new RegExp(`\\b${spec}\\b`).test(text));

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const calleeText = node.expression.getText();
      if (CONTEXT_CALLEES.has(calleeText)) contextCalls.push(calleeText);

      if (calleeText === 'useEffect' || calleeText === 'React.useEffect') {
        effects.push('useEffect');
        const calledDep = findCalledDependency(node.getText());
        if (calledDep) asyncFlows.push({ trigger: 'mount', sourceDependency: calledDep });
      }
    }

    // const [x, setX] = useState(init)
    if (
      ts.isVariableDeclaration(node) &&
      ts.isArrayBindingPattern(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const callee = node.initializer.expression.getText();
      if (callee === 'useState' || callee === 'React.useState') {
        const [firstEl, secondEl] = node.name.elements;
        if (
          firstEl &&
          ts.isBindingElement(firstEl) &&
          ts.isIdentifier(firstEl.name) &&
          secondEl &&
          ts.isBindingElement(secondEl) &&
          ts.isIdentifier(secondEl.name)
        ) {
          const initArg = node.initializer.arguments[0];
          state.push({
            name: firstEl.name.text,
            setterName: secondEl.name.text,
            initialValueExpression: initArg ? initArg.getText() : 'undefined',
            inferredType: inferStateType(initArg),
          });
        }
      }
    }

    // async handlers calling imported dependencies
    if (
      (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      node !== fnNode &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    ) {
      const calledDep = findCalledDependency(node.getText());
      if (calledDep) {
        const handlerName =
          ts.isFunctionDeclaration(node) && node.name
            ? node.name.text
            : node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
              ? node.parent.name.text
              : undefined;
        asyncFlows.push({
          trigger: handlerName && /submit/i.test(handlerName) ? 'submit' : 'click',
          sourceDependency: calledDep,
          handlerName,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  if (fnNode.body) visit(fnNode.body);
  return { state, effects, asyncFlows, contextCalls };
}

/* -------------------------------------------------------------------------- */
/* JSX                                                                         */
/* -------------------------------------------------------------------------- */

export interface JsxAnalysisOptions {
  /** Use the idle label of `{busy ? 'Saving' : 'Save'}` as element text. */
  ternaryFallbackText: boolean;
  /** Diagnostic for a lowercase HTML tag outside the assertion set. */
  unsupportedElement: (tag: string) => Diagnostic;
  /**
   * Hook bindings (Advanced). When given, loading/error/retry UI driven by hook state
   * (`mutation.isPending`, `{ isError }`, `refetch`) is written back onto the bindings.
   */
  hookBindings?: HookBindingModel[];
}

export interface JsxAnalysisResult {
  elements: ElementModel[];
  interactions: InteractionModel[];
  conditions: ConditionModel[];
  lists: ListRenderModel[];
}

const ERROR_FLAGS = ['error', 'isError'];
const LOADING_FLAGS = ['isPending', 'isLoading', 'isFetching'];

export function analyzeJsxTree(
  fnNode: ComponentFunction,
  props: PropModel[],
  state: StateModel[],
  diagnostics: Diagnostic[],
  options: JsxAnalysisOptions
): JsxAnalysisResult {
  const elements: ElementModel[] = [];
  const interactions: InteractionModel[] = [];
  const conditions: ConditionModel[] = [];
  const lists: ListRenderModel[] = [];
  const propNames = new Set(props.map((p) => p.name));
  const stateNames = new Set(state.map((s) => s.name));
  const hookBindings = options.hookBindings ?? [];
  const directText = (children: ts.NodeArray<ts.JsxChild>) =>
    extractDirectText(children, options.ternaryFallbackText);

  if (!fnNode.body) return { elements, interactions, conditions, lists };
  const body = fnNode.body;

  // Pass 1: <label htmlFor="id">Text</label>
  const labelByForId = new Map<string, string>();
  const collectLabels = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === 'label') {
      const forAttr = getStringAttr(node.openingElement.attributes, 'htmlFor');
      const labelText = directText(node.children);
      if (forAttr && labelText) labelByForId.set(forAttr, labelText);
    }
    ts.forEachChild(node, collectLabels);
  };
  collectLabels(body);

  // Pass 1b: local handlers (handleSubmit) → the callback prop they invoke (onSubmit)
  const localHandlerToProp = new Map<string, string>();
  const collectLocalHandlers = (node: ts.Node): void => {
    let fnName: string | undefined;
    let handlerBody: ts.Node | undefined;
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      fnName = node.name.text;
      handlerBody = node.body;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      fnName = node.name.text;
      handlerBody = node.initializer.body;
    }

    if (fnName && handlerBody && node !== fnNode) {
      let matchedProp: string | undefined;
      const findPropCall = (inner: ts.Node): void => {
        if (matchedProp) return;
        // A prop called inside a nested callback (onSuccess, then, setTimeout) is not a
        // synchronous effect of the handler, so it cannot be asserted right after the event.
        if (inner !== handlerBody && isFunctionLike(inner)) return;
        if (
          ts.isCallExpression(inner) &&
          ts.isIdentifier(inner.expression) &&
          propNames.has(inner.expression.text)
        ) {
          matchedProp = inner.expression.text;
          return;
        }
        ts.forEachChild(inner, findPropCall);
      };
      findPropCall(handlerBody);
      if (matchedProp) localHandlerToProp.set(fnName, matchedProp);
    }
    ts.forEachChild(node, collectLocalHandlers);
  };
  collectLocalHandlers(body);

  // Pass 2: elements, interactions, conditionals, lists, hook-driven UI
  const visit = (node: ts.Node, wrappingLabel?: string, visibleWhen?: string): void => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = opening.tagName.getText();
      const children = ts.isJsxElement(node) ? node.children : undefined;

      const currentLabel =
        tag === 'label' && children ? (directText(children) ?? wrappingLabel) : wrappingLabel;

      const idAttr = getStringAttr(opening.attributes, 'id');
      const ariaLabel = getStringAttr(opening.attributes, 'aria-label');
      const placeholder = getStringAttr(opening.attributes, 'placeholder');
      const inputType = getStringAttr(opening.attributes, 'type');
      const resolvedLabel =
        ariaLabel ?? (idAttr ? labelByForId.get(idAttr) : undefined) ?? wrappingLabel;

      const textContent = children ? directText(children) : undefined;
      const boundExpr = children ? extractBoundExpression(children) : undefined;
      const rootBoundIdent = boundExpr?.split('.')[0];
      const boundProp =
        boundExpr && rootBoundIdent && propNames.has(rootBoundIdent) ? boundExpr : undefined;
      const boundState = boundExpr && stateNames.has(boundExpr) ? boundExpr : undefined;

      const disabledExpr = getExprAttr(opening.attributes, 'disabled');
      const disabledProp = disabledExpr && propNames.has(disabledExpr) ? disabledExpr : undefined;
      const disabledState = disabledExpr && stateNames.has(disabledExpr) ? disabledExpr : undefined;

      const hasNestedJsx = Boolean(
        children?.some((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c))
      );

      // `<p>{profile.name}</p>`: the element's whole text is one expression
      const meaningful = children?.filter((c) => !(ts.isJsxText(c) && c.getText().trim() === '')) ?? [];
      const sole = meaningful.length === 1 ? meaningful[0] : undefined;
      // Also `{done ? 'Saved' : label}`, `{notice ?? 'None'}` and template strings over data
      const boundExpression =
        sole && ts.isJsxExpression(sole) && sole.expression &&
        (ts.isIdentifier(sole.expression) ||
          ts.isPropertyAccessExpression(sole.expression) ||
          ts.isConditionalExpression(sole.expression) ||
          ts.isTemplateExpression(sole.expression) ||
          (ts.isBinaryExpression(sole.expression) &&
            (sole.expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
              sole.expression.operatorToken.kind === ts.SyntaxKind.BarBarToken)))
          ? sole.expression.getText()
          : undefined;
      const hookBoundLocals = new Set(
        hookBindings.flatMap((b) => [b.assignedVar, ...(b.destructuredProps ?? [])].filter(Boolean) as string[])
      );
      const listMatch = visibleWhen ? [...visibleWhen.matchAll(/each of ([\w.?]+) as (\w+)/g)].pop() : undefined;
      const listItem = listMatch ? { source: listMatch[1]!, itemVar: listMatch[2]! } : undefined;
      const rootOfBound = boundExpression?.split(/\??\./)[0];
      const showsData = Boolean(
        rootOfBound && (hookBoundLocals.has(rootOfBound) || listItem?.itemVar === rootOfBound)
      );

      // Leaf <span>/<div> rendering a direct prop/state binding counts as text content
      const role =
        mapTagToRole(tag, inputType) ??
        ((tag === 'span' || tag === 'div') && (boundProp || boundState || showsData) && !hasNestedJsx
          ? 'paragraph'
          : undefined);

      if (role) {
        elements.push({
          tag,
          role,
          textContent,
          labelText: resolvedLabel,
          placeholder,
          inputType,
          boundProp,
          boundState,
          hasDisabledAttr: Boolean(disabledExpr || hasBooleanAttr(opening.attributes, 'disabled')),
          disabledProp,
          disabledState,
          visibleWhen,
          ...(boundExpression ? { boundExpression } : {}),
          ...(meaningful.some((c) => ts.isJsxText(c)) && meaningful.some((c) => ts.isJsxExpression(c))
            ? { mixedText: true }
            : {}),
          ...(listItem ? { listItem } : {}),
        });
      } else if (/^[a-z]/.test(tag) && !LAYOUT_TAGS.has(tag)) {
        diagnostics.push(options.unsupportedElement(tag));
      }

      // Retry affordance: <button onClick={() => query.refetch()}>Retry</button>
      if (role === 'button' && hookBindings.length > 0) {
        const onClickExpr = getExprAttr(opening.attributes, 'onClick');
        if (onClickExpr && /\brefetch\b/.test(onClickExpr)) {
          const binding = hookBindings.find(
            (b) =>
              (b.assignedVar && onClickExpr.includes(`${b.assignedVar}.refetch`)) ||
              b.destructuredProps?.includes('refetch')
          );
          const name = textContent ?? ariaLabel;
          if (binding && name && !binding.retryText) binding.retryText = name;
        }
      }

      for (const eventName of ['onClick', 'onChange', 'onSubmit'] as const) {
        const handlerExpr = getExprAttr(opening.attributes, eventName);
        if (!handlerExpr) continue;
        const cleanHandler = handlerExpr.replace(/^\(\)\s*=>\s*/, '').replace(/\(\)$/, '');
        interactions.push({
          event: eventName,
          elementTag: tag,
          elementText: textContent ?? resolvedLabel ?? placeholder,
          handlerProp: propNames.has(cleanHandler)
            ? cleanHandler
            : localHandlerToProp.get(cleanHandler),
          handlerName: /^[A-Za-z_$][\w$]*$/.test(cleanHandler) ? cleanHandler : undefined,
          visibleWhen,
        });
      }

      if (children) {
        for (const child of children) visit(child, currentLabel, visibleWhen);
      }
      return;
    }

    if (ts.isJsxExpression(node) && node.expression) {
      const expr = node.expression;
      collectPropConditionsAndLists(expr, propNames, stateNames, conditions, lists);
      if (hookBindings.length > 0) detectHookDrivenUi(expr, hookBindings);
      visitBranches(expr, wrappingLabel, visibleWhen);
      return;
    }

    // if (cond) return <X /> — X only renders when cond holds
    if (ts.isIfStatement(node)) {
      const cond = node.expression.getText();
      visit(node.expression, wrappingLabel, visibleWhen);
      visit(node.thenStatement, wrappingLabel, andCondition(visibleWhen, cond));
      if (node.elseStatement) {
        visit(node.elseStatement, wrappingLabel, andCondition(visibleWhen, `!(${cond})`));
      }
      // `if (isLoading) return <p>Loading…</p>` drives hook UI just like `{isLoading && …}`
      if (hookBindings.length > 0) detectHookDrivenUiFrom(node.expression, node.thenStatement, hookBindings);
      return;
    }

    // Early-return guards: everything after `if (cond) return …` renders only when !cond
    if (ts.isBlock(node) && node !== body) {
      visitStatements(node.statements, wrappingLabel, visibleWhen);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, wrappingLabel, visibleWhen));
  };

  /** Records the condition under which JSX inside {a && <X/>}, {c ? <A/> : <B/>} or .map renders. */
  const visitBranches = (expr: ts.Expression, label?: string, visibleWhen?: string): void => {
    const e = ts.isParenthesizedExpression(expr) ? expr.expression : expr;
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      visit(e.left, label, visibleWhen);
      visitBranches(e.right, label, andCondition(visibleWhen, e.left.getText()));
      return;
    }
    if (ts.isConditionalExpression(e)) {
      const cond = e.condition.getText();
      visit(e.condition, label, visibleWhen);
      visitBranches(e.whenTrue, label, andCondition(visibleWhen, cond));
      visitBranches(e.whenFalse, label, andCondition(visibleWhen, `!(${cond})`));
      return;
    }
    if (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      e.expression.name.text === 'map'
    ) {
      const callback = e.arguments[0];
      const itemParam =
        callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
        callback.parameters[0] && ts.isIdentifier(callback.parameters[0].name)
          ? callback.parameters[0].name.text
          : undefined;
      const each = andCondition(
        visibleWhen,
        `each of ${e.expression.expression.getText()}${itemParam ? ` as ${itemParam}` : ''}`
      );
      for (const arg of e.arguments) visit(arg, label, each);
      return;
    }
    visit(e, label, visibleWhen);
  };

  function visitStatements(
    statements: ts.NodeArray<ts.Statement>,
    label: string | undefined,
    visibleWhen: string | undefined
  ): void {
    let current = visibleWhen;
    for (const statement of statements) {
      visit(statement, label, current);
      if (isEarlyReturnGuard(statement)) {
        current = andCondition(current, `!(${statement.expression.getText()})`);
      }
    }
  }

  if (ts.isBlock(body)) visitStatements(body.statements, undefined, undefined);
  else visit(body);
  return { elements, interactions, conditions, lists };
}

function collectPropConditionsAndLists(
  expr: ts.Expression,
  propNames: Set<string>,
  stateNames: Set<string>,
  conditions: ConditionModel[],
  lists: ListRenderModel[]
): void {
  // {showNote && <p>Note</p>}
  if (
    ts.isBinaryExpression(expr) &&
    expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
    ts.isIdentifier(expr.left)
  ) {
    const condName = expr.left.text;
    const branch = inspectJsxBranch(expr.right);
    if (branch && propNames.has(condName)) {
      conditions.push({
        kind: 'logical-and',
        conditionProp: condName,
        renderedTag: branch.tag,
        renderedText: branch.text,
        boundProp: branch.boundIdent && propNames.has(branch.boundIdent) ? branch.boundIdent : undefined,
      });
    }
  }

  // {isActive ? <span>Active</span> : <span>Inactive</span>}
  if (ts.isConditionalExpression(expr) && ts.isIdentifier(expr.condition)) {
    const condName = expr.condition.text;
    const trueBranch = inspectJsxBranch(expr.whenTrue);
    const falseBranch = inspectJsxBranch(expr.whenFalse);
    if (trueBranch && falseBranch && propNames.has(condName)) {
      conditions.push({
        kind: 'ternary',
        conditionProp: condName,
        renderedTag: trueBranch.tag,
        renderedText: trueBranch.text,
        falseRenderedTag: falseBranch.tag,
        falseRenderedText: falseBranch.text,
      });
    }
  }

  // {items.map((item) => <li key={item.id}>{item.title}</li>)}
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === 'map' &&
    ts.isIdentifier(expr.expression.expression)
  ) {
    const sourceName = expr.expression.expression.text;
    const callback = expr.arguments[0];
    if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
      const firstParam = callback.parameters[0];
      if (firstParam && ts.isIdentifier(firstParam.name)) {
        const itemVar = firstParam.name.text;
        lists.push({
          sourceKind: stateNames.has(sourceName) ? 'state' : 'prop',
          sourceName,
          itemVar,
          renderedTag: extractRootJsxTag(callback.body) ?? 'li',
          itemFields: collectItemPropertyAccesses(callback.body, itemVar),
        });
      }
    }
  }
}

function andCondition(outer: string | undefined, inner: string): string {
  return outer ? `${outer} && ${inner}` : inner;
}

function isFunctionLike(node: ts.Node): boolean {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);
}

/** Matches `loginMutation.isPending` (assigned var) or `isPending` (destructured). */
function findBindingForFlag(
  hookBindings: HookBindingModel[],
  exprText: string,
  flags: string[]
): HookBindingModel | undefined {
  for (const b of hookBindings) {
    for (const flag of flags) {
      if (b.assignedVar && exprText === `${b.assignedVar}.${flag}`) return b;
      if (b.destructuredProps?.includes(flag) && exprText === flag) return b;
    }
  }
  return undefined;
}

/** Loading/error text bound to hook state; the first match in source order wins. */
function detectHookDrivenUi(expr: ts.Expression, hookBindings: HookBindingModel[]): void {
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    detectHookDrivenUiFrom(expr.left, expr.right, hookBindings);
  } else if (ts.isConditionalExpression(expr)) {
    detectHookDrivenUiFrom(expr.condition, expr.whenTrue, hookBindings);
  }
}

/**
 * `cond` shows `shown`. A flag also counts when it is one side of `||`
 * (`if (isError || !config) return <Alert/>`): setting it alone shows the branch.
 */
function detectHookDrivenUiFrom(
  condition: ts.Expression,
  shown: ts.Node,
  hookBindings: HookBindingModel[]
): void {
  const candidates: string[] = [];
  const collect = (e: ts.Expression): void => {
    const u = ts.isParenthesizedExpression(e) ? e.expression : e;
    if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      collect(u.left);
      collect(u.right);
    } else {
      candidates.push(u.getText());
    }
  };
  collect(condition);

  for (const condText of candidates) {
    const loadingBinding = findBindingForFlag(hookBindings, condText, LOADING_FLAGS);
    if (loadingBinding && !loadingBinding.loadingText) {
      const text = branchMessageText(shown);
      if (text) loadingBinding.loadingText = text;
    }
    const errorBinding = findBindingForFlag(hookBindings, condText, ERROR_FLAGS);
    if (errorBinding && !errorBinding.errorText) {
      const text = branchMessageText(shown);
      if (text) errorBinding.errorText = text;
    }
  }
}

/** `if (cond) return …` with no else, where the then-branch always returns. */
function isEarlyReturnGuard(statement: ts.Statement): statement is ts.IfStatement {
  if (!ts.isIfStatement(statement) || statement.elseStatement) return false;
  const then = statement.thenStatement;
  if (ts.isReturnStatement(then)) return true;
  return ts.isBlock(then) && then.statements.length > 0 && ts.isReturnStatement(then.statements[then.statements.length - 1]!);
}
