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
  collectItemDisplayFields,
  extractBoundExpression,
  extractDirectText,
  extractFullText,
  extractRootJsxTag,
  getExprAttr,
  getStringAttr,
  hasBooleanAttr,
  inferStateType,
  inspectJsxBranch,
  linesOf,
  mapTagToRole,
  translatedKey,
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

  // The imported function the code calls (`await saveTask(…)`), preferring awaited calls.
  // A name that only appears as an argument (`api.get(API_ENDPOINTS.X)`) is not a dependency
  // the flow calls, and mocking it would break the code that reads it.
  const findCalledDependency = (scope: ts.Node): string | undefined => {
    let awaited: string | undefined;
    let called: string | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && importedSpecifiers.has(node.expression.text)) {
        const name = node.expression.text;
        const parent = node.parent;
        if (!awaited && parent && ts.isAwaitExpression(parent)) awaited = name;
        called ??= name;
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
    return awaited ?? called;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const calleeText = node.expression.getText();
      if (CONTEXT_CALLEES.has(calleeText)) contextCalls.push(calleeText);

      if (calleeText === 'useEffect' || calleeText === 'React.useEffect') {
        effects.push('useEffect');
        const calledDep = findCalledDependency(node);
        if (calledDep) asyncFlows.push({ trigger: 'mount', sourceDependency: calledDep, lines: linesOf(node) });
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
            lines: linesOf(node),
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
      const calledDep = findCalledDependency(node);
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
          lines: linesOf(node),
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
  // `const { t } = useTranslation()`: tests mock i18n to return keys, so `{t('auth.title')}`
  // is on screen as "auth.title"
  const translate = new Set(hookBindings.filter((b) => b.kind === 'i18n').flatMap((b) => b.destructuredProps ?? []));
  const directText = (children: ts.NodeArray<ts.JsxChild>) =>
    extractDirectText(children, options.ternaryFallbackText, translate);
  /** A label's whole text (`Email<span>*</span>` is "Email*"), else its direct text. */
  const labelText = (children: ts.NodeArray<ts.JsxChild>) => extractFullText(children, translate) ?? directText(children);
  /** `placeholder="Email"` or `placeholder={t('auth.email')}` */
  const textAttr = (attrs: ts.JsxAttributes, name: string): string | undefined => {
    const literal = getStringAttr(attrs, name);
    if (literal !== undefined) return literal;
    for (const prop of attrs.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText() === name && prop.initializer && ts.isJsxExpression(prop.initializer)) {
        return translatedKey(prop.initializer.expression, translate);
      }
    }
    return undefined;
  };

  if (!fnNode.body) return { elements, interactions, conditions, lists };
  const body = fnNode.body;

  // Pass 1: <label htmlFor="id">Text</label>
  const labelByForId = new Map<string, string>();
  const collectLabels = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === 'label') {
      const forAttr = getStringAttr(node.openingElement.attributes, 'htmlFor');
      const text = labelText(node.children);
      if (forAttr && text) labelByForId.set(forAttr, text);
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

  // Overlays (Popover, Dialog, DropdownMenu, …): their content is only rendered while open.
  // Each entry is the open condition of an enclosing overlay root, `false` when closed.
  const overlayOpen: string[] = [];

  // `const emptyState = (<div>…</div>)`: JSX kept in a variable is on screen only where the
  // variable is rendered as a child (`{emptyState}`), not where it is declared or passed on
  const jsxVars = new Map<string, ts.Expression>();
  const expanding = new Set<string>();
  if (ts.isBlock(body)) {
    for (const stmt of body.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        let init = decl.initializer;
        while (init && ts.isParenthesizedExpression(init)) init = init.expression;
        if (init && ts.isIdentifier(decl.name) && (ts.isJsxElement(init) || ts.isJsxSelfClosingElement(init) || ts.isJsxFragment(init))) {
          jsxVars.set(decl.name.text, init);
        }
      }
    }
  }

  // Form libraries (shadcn/ui `Form*` over react-hook-form): `<FormField name render={…}>`
  // renders its `render` output; `<FormLabel>` labels the element `<FormControl>` wraps
  // directly (its id is set on that child, so a wrapper <div> is labelled, not the input).
  const formItemLabels: Array<string | undefined> = [];
  const fieldNames: string[] = [];
  const findFormLabel = (node: ts.Node): string | undefined => {
    let found: string | undefined;
    const walk = (n: ts.Node): void => {
      if (found !== undefined) return;
      if (ts.isJsxElement(n) && /^FormLabel$/.test(n.openingElement.tagName.getText())) {
        found = labelText(n.children) ?? '';
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return found || undefined;
  };

  // Pass 2: elements, interactions, conditionals, lists, hook-driven UI
  const visit = (node: ts.Node, wrappingLabel?: string, outerVisibleWhen?: string): void => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = opening.tagName.getText();
      const overlayRoot = OVERLAY_ROOT.test(tag);
      const visibleWhen = OVERLAY_CONTENT.test(tag)
        ? andCondition(outerVisibleWhen, overlayOpen[overlayOpen.length - 1] ?? 'false')
        : outerVisibleWhen;
      if (overlayRoot) {
        const openExpr = getExprAttr(opening.attributes, 'open');
        overlayOpen.push(
          hasBooleanAttr(opening.attributes, 'defaultOpen') || hasBooleanAttr(opening.attributes, 'open') || openExpr === 'true'
            ? 'true'
            : openExpr && /^[\w$.?!]+$/.test(openExpr)
              ? openExpr
              : 'false'
        );
      }
      const children = ts.isJsxElement(node) ? node.children : undefined;

      const currentLabel =
        tag === 'label' && children ? (labelText(children) ?? wrappingLabel) : wrappingLabel;

      const idAttr = getStringAttr(opening.attributes, 'id');
      const ariaLabel = textAttr(opening.attributes, 'aria-label');
      const placeholder = textAttr(opening.attributes, 'placeholder');
      const fieldName = getStringAttr(opening.attributes, 'name') ?? fieldNames[fieldNames.length - 1];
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

      // `{loading ? t('common.loading') : t('submit')}`: the text shown while the condition holds
      let textWhen: { condition: string; text?: string } | undefined;
      if (options.ternaryFallbackText && sole && ts.isJsxExpression(sole) && sole.expression && ts.isConditionalExpression(sole.expression)) {
        const { condition, whenTrue } = sole.expression;
        textWhen = {
          condition: condition.getText(),
          text: ts.isStringLiteral(whenTrue) ? whenTrue.text : translatedKey(whenTrue, translate),
        };
      }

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
          ...(fieldName && role !== 'button' && role !== 'heading' && role !== 'paragraph' && role !== 'form' ? { fieldName } : {}),
          boundProp,
          boundState,
          hasDisabledAttr: Boolean(disabledExpr || hasBooleanAttr(opening.attributes, 'disabled')),
          disabledProp,
          disabledState,
          visibleWhen,
          ...(boundExpression ? { boundExpression } : {}),
          ...(textWhen && textContent ? { textWhen } : {}),
          ...(meaningful.some((c) => ts.isJsxText(c)) && meaningful.some((c) => ts.isJsxExpression(c))
            ? { mixedText: true }
            : {}),
          ...(listItem ? { listItem } : {}),
          lines: linesOf(node),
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
          lines: linesOf(opening),
        });
      }

      // `<FormField name="email" render={({ field }) => (…)} />` renders its render output
      const renderProp = /^(FormField|Controller)$/.test(tag) ? opening.attributes.properties.find(
        (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === 'render'
      ) : undefined;
      const renderFn = renderProp?.initializer && ts.isJsxExpression(renderProp.initializer) ? renderProp.initializer.expression : undefined;
      if (renderFn && (ts.isArrowFunction(renderFn) || ts.isFunctionExpression(renderFn))) {
        const name = getStringAttr(opening.attributes, 'name');
        if (name) fieldNames.push(name);
        if (ts.isBlock(renderFn.body)) visitStatements(renderFn.body.statements, currentLabel, visibleWhen);
        else visit(renderFn.body, currentLabel, visibleWhen);
        if (name) fieldNames.pop();
      }

      const formItem = /^FormItem$/.test(tag);
      if (formItem) formItemLabels.push(children ? findFormLabel(node) : undefined);
      if (children) {
        const controlLabel = /^FormControl$/.test(tag) ? formItemLabels[formItemLabels.length - 1] : undefined;
        for (const child of children) {
          // only a control FormControl wraps directly gets the label's id; a wrapper <div>
          // gets it instead, and the input inside is left unlabelled
          const childOpening = ts.isJsxElement(child) ? child.openingElement : ts.isJsxSelfClosingElement(child) ? child : undefined;
          const childRole = childOpening ? mapTagToRole(childOpening.tagName.getText(), getStringAttr(childOpening.attributes, 'type')) : undefined;
          const labelled = controlLabel !== undefined && (childRole === 'textbox' || childRole === 'combobox' || childRole === 'checkbox');
          visit(child, labelled ? controlLabel : currentLabel, visibleWhen);
        }
      }
      if (formItem) formItemLabels.pop();
      if (overlayRoot) overlayOpen.pop();
      return;
    }
    const visibleWhen = outerVisibleWhen;

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && jsxVars.has(node.name.text)) return;
    if (ts.isJsxExpression(node) && node.expression && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const jsx = jsxVars.get(name);
      if (jsx && !expanding.has(name)) {
        expanding.add(name);
        visit(jsx, wrappingLabel, visibleWhen);
        expanding.delete(name);
        return;
      }
    }

    if (ts.isJsxExpression(node) && node.expression) {
      const expr = node.expression;
      const listsBefore = lists.length;
      collectPropConditionsAndLists(expr, propNames, stateNames, conditions, lists);
      for (const list of lists.slice(listsBefore)) if (visibleWhen) list.visibleWhen = visibleWhen;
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
    // `{isEmpty && emptyState}`: the variable's JSX renders under this branch's condition
    if (ts.isIdentifier(e) && jsxVars.has(e.text) && !expanding.has(e.text)) {
      expanding.add(e.text);
      visit(jsxVars.get(e.text)!, label, visibleWhen);
      expanding.delete(e.text);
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
        lines: linesOf(expr),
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
        lines: linesOf(expr),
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
          renderedTag: listItemRoot(callback.body),
          itemFields: collectItemPropertyAccesses(callback.body, itemVar),
          displayFields: collectItemDisplayFields(callback.body, itemVar),
          lines: linesOf(expr),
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

/** Radix/shadcn-style overlay roots (`Popover`, `DropdownMenu`, `Dialog.Root`) and their content parts. */
const OVERLAY_ROOT =
  /^(?:Popover|DropdownMenu|Dialog|AlertDialog|Sheet|Drawer|Tooltip|HoverCard|ContextMenu|Menubar|Select|Collapsible|NavigationMenu)(?:\.Root)?$/;
const OVERLAY_CONTENT =
  /^(?:Popover|DropdownMenu|Dialog|AlertDialog|Sheet|Drawer|Tooltip|HoverCard|ContextMenu|Menubar|Select|Collapsible|NavigationMenu)(?:Content|\.Content)$/;

/**
 * The element each item renders in. A fragment, or an item rendered bare
 * (`<Fragment key={i}>{action}</Fragment>`), gives no element of its own: '' (adjacent
 * items then merge into one text node, so they cannot be matched one by one).
 */
function listItemRoot(body: ts.ConciseBody): string {
  let e: ts.Node = body;
  if (ts.isBlock(e)) {
    const ret = e.statements.find(ts.isReturnStatement);
    if (!ret?.expression) return extractRootJsxTag(body) ?? '';
    e = ret.expression;
  }
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  if (ts.isJsxFragment(e)) return '';
  const tag = ts.isJsxElement(e) ? e.openingElement.tagName.getText() : ts.isJsxSelfClosingElement(e) ? e.tagName.getText() : undefined;
  if (tag === undefined) return '';
  return /^(?:React\.)?Fragment$/.test(tag) ? '' : tag;
}
