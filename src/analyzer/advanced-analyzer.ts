import * as ts from 'typescript';
import type {
  AsyncFlowModel,
  ComponentModel,
  ConditionModel,
  DependencyModel,
  ElementModel,
  ExportKind,
  HookBindingKind,
  HookBindingModel,
  InteractionModel,
  ListRenderModel,
  PropKind,
  PropModel,
  PropShapeField,
  ProviderKind,
  ProviderRequirementModel,
  StateModel,
} from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';

const ROUTER_PACKAGES = new Set([
  'react-router',
  'react-router-dom',
  '@tanstack/react-router',
]);

const QUERY_PACKAGES = new Set(['@tanstack/react-query', 'react-query', 'swr']);

const STORE_PACKAGES = new Set([
  'zustand',
  'redux',
  '@reduxjs/toolkit',
  'react-redux',
  'jotai',
  'recoil',
  'mobx',
  'mobx-react',
  'mobx-react-lite',
]);

const I18N_PACKAGES = new Set(['react-i18next']);

const QUERY_HOOK_PATTERN = /^use[A-Z]\w*(?:Query|InfiniteQuery|SuspenseQuery)$/;
const MUTATION_HOOK_PATTERN = /^use[A-Z]\w*Mutation$/;
const STORE_OR_SESSION_HOOK_PATTERN =
  /^use[A-Z]\w*(?:Store|Session|Auth|Context|Selector|Dispatch)$/;

const LAYOUT_TAGS = new Set([
  'div',
  'span',
  'section',
  'main',
  'header',
  'footer',
  'article',
  'aside',
  'nav',
  'ul',
  'ol',
  'li',
  'label',
  'form',
  'fieldset',
  'legend',
]);

export function analyzeAdvancedComponent(sourceFile: ts.SourceFile): ComponentModel {
  const diagnostics: Diagnostic[] = [];
  const sourcePath = sourceFile.fileName;

  const localTypes = collectLocalTypeShapes(sourceFile);
  const { dependencies, providers, providerRequirements, hookSourceMap } =
    analyzeAdvancedImports(sourceFile);

  const componentInfo = findExportedComponent(sourceFile);

  if (!componentInfo) {
    diagnostics.push({
      code: 'NO_EXPORTED_COMPONENT',
      severity: 'error',
      message: 'No exported React functional component found in file.',
    });
    return {
      name: 'UnknownComponent',
      sourcePath,
      exportKind: 'named',
      props: [],
      elements: [],
      interactions: [],
      conditions: [],
      lists: [],
      state: [],
      effects: [],
      dependencies,
      providers,
      providerRequirements,
      hookBindings: [],
      asyncFlows: [],
      diagnostics,
    };
  }

  const props = extractProps(componentInfo.node, localTypes, diagnostics);
  const { state, effects, asyncFlows, hookBindings } = analyzeAdvancedHooks(
    componentInfo.node,
    dependencies,
    hookSourceMap,
    providerRequirements,
    providers
  );

  const { elements, interactions, conditions, lists } = analyzeJsxTree(
    componentInfo.node,
    props,
    state,
    hookBindings,
    diagnostics
  );

  return {
    name: componentInfo.name,
    sourcePath,
    exportKind: componentInfo.exportKind,
    props,
    elements,
    interactions,
    conditions,
    lists,
    state,
    effects,
    dependencies,
    providers,
    providerRequirements,
    hookBindings,
    asyncFlows,
    diagnostics,
  };
}

interface HookImportInfo {
  source: string;
  kind: HookBindingKind;
}

function analyzeAdvancedImports(sourceFile: ts.SourceFile): {
  dependencies: DependencyModel[];
  providers: string[];
  providerRequirements: ProviderRequirementModel[];
  hookSourceMap: Map<string, HookImportInfo>;
} {
  const dependencies: DependencyModel[] = [];
  const providers: string[] = [];
  const providerRequirements: ProviderRequirementModel[] = [];
  const hookSourceMap = new Map<string, HookImportInfo>();

  const addProviderReq = (kind: ProviderKind, sourcePackage: string, hooksUsed: string[]) => {
    if (!providers.includes(sourcePackage)) {
      providers.push(sourcePackage);
    }
    const existing = providerRequirements.find(
      (p) => p.kind === kind && p.sourcePackage === sourcePackage
    );
    if (existing) {
      for (const h of hooksUsed) {
        if (!existing.hooksUsed.includes(h)) existing.hooksUsed.push(h);
      }
    } else {
      providerRequirements.push({ kind, sourcePackage, hooksUsed: [...hooksUsed] });
    }
  };

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.importClause?.isTypeOnly) continue;

    const source = stmt.moduleSpecifier.text;
    const specifiers: string[] = [];

    if (stmt.importClause?.name) {
      specifiers.push(stmt.importClause.name.text);
    }
    if (stmt.importClause?.namedBindings) {
      if (ts.isNamedImports(stmt.importClause.namedBindings)) {
        for (const el of stmt.importClause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          specifiers.push(el.name.text);
        }
      } else if (ts.isNamespaceImport(stmt.importClause.namedBindings)) {
        specifiers.push(stmt.importClause.namedBindings.name.text);
      }
    }

    if (stmt.importClause && specifiers.length === 0) continue;

    if (source === 'react') {
      if (specifiers.includes('useContext')) {
        addProviderReq('context', 'react', ['useContext']);
        hookSourceMap.set('useContext', { source: 'react', kind: 'context' });
      }
      continue;
    }

    if (ROUTER_PACKAGES.has(source)) {
      const hooks = specifiers.filter((s) => s.startsWith('use'));
      addProviderReq('router', source, hooks);
      for (const h of hooks) {
        hookSourceMap.set(h, { source, kind: 'router' });
      }
      dependencies.push({ source, specifiers, supportedInBasic: false });
      continue;
    }

    if (QUERY_PACKAGES.has(source)) {
      const hooks = specifiers.filter((s) => s.startsWith('use'));
      addProviderReq('query-client', source, hooks);
      for (const h of hooks) {
        const kind: HookBindingKind = MUTATION_HOOK_PATTERN.test(h) ? 'mutation' : 'query';
        hookSourceMap.set(h, { source, kind });
      }
      dependencies.push({ source, specifiers, supportedInBasic: false });
      continue;
    }

    if (I18N_PACKAGES.has(source)) {
      const hooks = specifiers.filter((s) => s.startsWith('use'));
      addProviderReq('i18n', source, hooks);
      for (const h of hooks) {
        hookSourceMap.set(h, { source, kind: 'i18n' });
      }
      dependencies.push({ source, specifiers, supportedInBasic: false });
      continue;
    }

    if (STORE_PACKAGES.has(source)) {
      const hooks = specifiers.filter((s) => s.startsWith('use'));
      addProviderReq('store', source, hooks);
      for (const h of hooks) {
        hookSourceMap.set(h, { source, kind: 'store' });
      }
      dependencies.push({ source, specifiers, supportedInBasic: false });
      continue;
    }

    // Local relative imports (custom queries, mutations, session hooks, child components, helpers)
    if (source.startsWith('.')) {
      dependencies.push({ source, specifiers, supportedInBasic: false });

      for (const spec of specifiers) {
        if (MUTATION_HOOK_PATTERN.test(spec)) {
          addProviderReq('query-client', source, [spec]);
          hookSourceMap.set(spec, { source, kind: 'mutation' });
        } else if (QUERY_HOOK_PATTERN.test(spec)) {
          addProviderReq('query-client', source, [spec]);
          hookSourceMap.set(spec, { source, kind: 'query' });
        } else if (STORE_OR_SESSION_HOOK_PATTERN.test(spec)) {
          addProviderReq('store', source, [spec]);
          hookSourceMap.set(spec, { source, kind: 'session' });
        }
      }
    }
  }

  return { dependencies, providers, providerRequirements, hookSourceMap };
}

function analyzeAdvancedHooks(
  fnNode: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
  dependencies: DependencyModel[],
  hookSourceMap: Map<string, HookImportInfo>,
  providerRequirements: ProviderRequirementModel[],
  providers: string[]
): {
  state: StateModel[];
  effects: string[];
  asyncFlows: AsyncFlowModel[];
  hookBindings: HookBindingModel[];
} {
  const state: StateModel[] = [];
  const effects: string[] = [];
  const asyncFlows: AsyncFlowModel[] = [];
  const hookBindings: HookBindingModel[] = [];
  const importedSpecifiers = new Set(dependencies.flatMap((d) => d.specifiers));

  function visit(node: ts.Node): void {
    // Track hook assignments: const loginMutation = useLoginMutation()
    // or const { login, status } = useAuthSession()
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const callee = node.initializer.expression.getText();

      if (callee === 'useState' || callee === 'React.useState') {
        if (ts.isArrayBindingPattern(node.name)) {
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
      } else if (hookSourceMap.has(callee)) {
        const info = hookSourceMap.get(callee)!;
        const binding: HookBindingModel = {
          hookName: callee,
          source: info.source,
          kind: info.kind,
        };

        if (ts.isIdentifier(node.name)) {
          binding.assignedVar = node.name.text;
        } else if (ts.isObjectBindingPattern(node.name)) {
          binding.destructuredProps = node.name.elements
            .map((el) => (ts.isIdentifier(el.name) ? el.name.text : undefined))
            .filter((n): n is string => Boolean(n));
        }

        hookBindings.push(binding);

        if (info.kind === 'mutation') {
          asyncFlows.push({
            trigger: 'submit',
            sourceDependency: callee,
          });
        } else if (info.kind === 'query') {
          asyncFlows.push({
            trigger: 'mount',
            sourceDependency: callee,
          });
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const calleeText = node.expression.getText();
      if (calleeText === 'useEffect' || calleeText === 'React.useEffect') {
        effects.push('useEffect');
        const effectText = node.getText();
        const calledDep = Array.from(importedSpecifiers).find((spec) =>
          new RegExp(`\\b${spec}\\b`).test(effectText)
        );
        if (calledDep) {
          asyncFlows.push({ trigger: 'mount', sourceDependency: calledDep });
        }
      }

      if (calleeText === 'useContext' || calleeText === 'React.useContext') {
        if (!providers.includes('react')) {
          providers.push('react');
          providerRequirements.push({
            kind: 'context',
            sourcePackage: 'react',
            hooksUsed: ['useContext'],
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  if (fnNode.body) {
    visit(fnNode.body);
  }

  return { state, effects, asyncFlows, hookBindings };
}

function collectLocalTypeShapes(sourceFile: ts.SourceFile): Map<string, PropShapeField[]> {
  const shapes = new Map<string, PropShapeField[]>();
  for (const stmt of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      shapes.set(stmt.name.text, extractMembersToFields(stmt.members));
    } else if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
      shapes.set(stmt.name.text, extractMembersToFields(stmt.type.members));
    }
  }
  return shapes;
}

function extractMembersToFields(members: ts.NodeArray<ts.TypeElement>): PropShapeField[] {
  const fields: PropShapeField[] = [];
  for (const member of members) {
    if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
      fields.push({
        name: member.name.text,
        type: member.type ? member.type.getText() : 'string',
        required: !member.questionToken,
      });
    }
  }
  return fields;
}

interface ComponentMatch {
  name: string;
  exportKind: ExportKind;
  node: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
}

function findExportedComponent(sourceFile: ts.SourceFile): ComponentMatch | null {
  let defaultExportName: string | null = null;
  const deferredNamedExports: string[] = [];
  const localFunctions = new Map<
    string,
    ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression
  >();

  for (const stmt of sourceFile.statements) {
    if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression)) {
      defaultExportName = stmt.expression.text;
    }

    if (
      ts.isExportDeclaration(stmt) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        deferredNamedExports.push(el.propertyName?.text ?? el.name.text);
      }
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const hasExport = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const hasDefault = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (hasExport) {
        return {
          name: stmt.name.text,
          exportKind: hasDefault ? 'default' : 'named',
          node: stmt,
        };
      }
      localFunctions.set(stmt.name.text, stmt);
    }

    if (ts.isVariableStatement(stmt)) {
      const hasExport = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          if (hasExport) {
            return {
              name: decl.name.text,
              exportKind: 'named',
              node: decl.initializer,
            };
          }
          localFunctions.set(decl.name.text, decl.initializer);
        }
      }
    }
  }

  if (defaultExportName && localFunctions.has(defaultExportName)) {
    return {
      name: defaultExportName,
      exportKind: 'default',
      node: localFunctions.get(defaultExportName)!,
    };
  }

  for (const name of deferredNamedExports) {
    if (localFunctions.has(name)) {
      return {
        name,
        exportKind: 'named',
        node: localFunctions.get(name)!,
      };
    }
  }

  return null;
}

function extractProps(
  fnNode: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
  localTypes: Map<string, PropShapeField[]>,
  diagnostics: Diagnostic[]
): PropModel[] {
  const firstParam = fnNode.parameters[0];
  if (!firstParam || !firstParam.type) return [];

  const members = resolveTypeMembers(firstParam.type, fnNode.getSourceFile());
  const props: PropModel[] = [];

  for (const member of members) {
    if (!ts.isPropertySignature(member) || !ts.isIdentifier(member.name)) continue;
    const name = member.name.text;
    const required = !member.questionToken;
    const typeNode = member.type;
    const typeText = typeNode ? typeNode.getText() : 'unknown';

    const classified = classifyPropType(name, typeNode, localTypes, diagnostics);
    props.push({
      name,
      type: typeText,
      required,
      kind: classified.kind,
      fields: classified.fields,
      unionLiterals: classified.unionLiterals,
    });
  }

  return props;
}

function resolveTypeMembers(
  typeNode: ts.TypeNode,
  sourceFile: ts.SourceFile
): ts.NodeArray<ts.TypeElement> | readonly ts.TypeElement[] {
  if (ts.isTypeLiteralNode(typeNode)) return typeNode.members;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const targetName = typeNode.typeName.text;
    for (const stmt of sourceFile.statements) {
      if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === targetName) {
        return stmt.members;
      }
      if (
        ts.isTypeAliasDeclaration(stmt) &&
        stmt.name.text === targetName &&
        ts.isTypeLiteralNode(stmt.type)
      ) {
        return stmt.type.members;
      }
    }
  }
  return [];
}

function classifyPropType(
  propName: string,
  typeNode: ts.TypeNode | undefined,
  localTypes: Map<string, PropShapeField[]>,
  diagnostics: Diagnostic[]
): { kind: PropKind; fields?: PropShapeField[]; unionLiterals?: string[] } {
  if (!typeNode) return { kind: 'primitive' };

  if (
    typeNode.kind === ts.SyntaxKind.StringKeyword ||
    typeNode.kind === ts.SyntaxKind.NumberKeyword ||
    typeNode.kind === ts.SyntaxKind.BooleanKeyword
  ) {
    return { kind: 'primitive' };
  }

  if (ts.isFunctionTypeNode(typeNode)) return { kind: 'function' };

  if (ts.isUnionTypeNode(typeNode)) {
    const literals: string[] = [];
    for (const part of typeNode.types) {
      if (ts.isLiteralTypeNode(part) && ts.isStringLiteral(part.literal)) {
        literals.push(part.literal.text);
      }
    }
    if (literals.length > 0) return { kind: 'union', unionLiterals: literals };
  }

  if (ts.isArrayTypeNode(typeNode)) {
    const elemType = typeNode.elementType;
    if (ts.isTypeLiteralNode(elemType)) {
      return { kind: 'array', fields: extractMembersToFields(elemType.members) };
    }
    if (ts.isTypeReferenceNode(elemType) && ts.isIdentifier(elemType.typeName)) {
      return { kind: 'array', fields: localTypes.get(elemType.typeName.text) };
    }
    return { kind: 'array' };
  }

  if (ts.isTypeLiteralNode(typeNode)) {
    return { kind: 'object', fields: extractMembersToFields(typeNode.members) };
  }

  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const refName = typeNode.typeName.text;
    if (refName === 'Array') {
      const inner = typeNode.typeArguments?.[0];
      if (inner && ts.isTypeLiteralNode(inner)) {
        return { kind: 'array', fields: extractMembersToFields(inner.members) };
      }
      if (inner && ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName)) {
        return { kind: 'array', fields: localTypes.get(inner.typeName.text) };
      }
      return { kind: 'array' };
    }
    if (localTypes.has(refName)) {
      return { kind: 'object', fields: localTypes.get(refName) };
    }
  }

  diagnostics.push({
    code: 'UNSUPPORTED_PROP_ADVANCED',
    severity: 'warning',
    message: `Prop "${propName}" uses a complex type (${typeNode.getText()}); falling back to default placeholder.`,
  });
  return { kind: 'unsupported' };
}

function inferStateType(initArg: ts.Expression | undefined): StateModel['inferredType'] {
  if (!initArg) return 'unknown';
  if (ts.isStringLiteral(initArg) || ts.isNoSubstitutionTemplateLiteral(initArg)) return 'string';
  if (ts.isNumericLiteral(initArg)) return 'number';
  if (initArg.kind === ts.SyntaxKind.TrueKeyword || initArg.kind === ts.SyntaxKind.FalseKeyword) {
    return 'boolean';
  }
  if (ts.isArrayLiteralExpression(initArg)) return 'array';
  if (ts.isObjectLiteralExpression(initArg)) return 'object';
  return 'unknown';
}

function analyzeJsxTree(
  fnNode: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
  props: PropModel[],
  state: StateModel[],
  hookBindings: HookBindingModel[],
  diagnostics: Diagnostic[]
): {
  elements: ElementModel[];
  interactions: InteractionModel[];
  conditions: ConditionModel[];
  lists: ListRenderModel[];
} {
  const elements: ElementModel[] = [];
  const interactions: InteractionModel[] = [];
  const conditions: ConditionModel[] = [];
  const lists: ListRenderModel[] = [];
  const propNames = new Set(props.map((p) => p.name));
  const stateNames = new Set(state.map((s) => s.name));
  const labelByForId = new Map<string, string>();

  function collectLabels(node: ts.Node): void {
    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText();
      if (tag === 'label') {
        const forAttr = getStringAttr(node.openingElement.attributes, 'htmlFor');
        const labelText = extractDirectText(node.children);
        if (forAttr && labelText) {
          labelByForId.set(forAttr, labelText);
        }
      }
    }
    ts.forEachChild(node, collectLabels);
  }

  if (fnNode.body) collectLabels(fnNode.body);

  function visit(node: ts.Node, wrappingLabel?: string): void {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = opening.tagName.getText();
      const children = ts.isJsxElement(node) ? node.children : undefined;

      const currentLabel =
        tag === 'label' && children ? extractDirectText(children) ?? wrappingLabel : wrappingLabel;

      const idAttr = getStringAttr(opening.attributes, 'id');
      const ariaLabel = getStringAttr(opening.attributes, 'aria-label');
      const placeholder = getStringAttr(opening.attributes, 'placeholder');
      const inputType = getStringAttr(opening.attributes, 'type');
      const resolvedLabel =
        ariaLabel ?? (idAttr ? labelByForId.get(idAttr) : undefined) ?? wrappingLabel;

      const textContent = children ? extractDirectText(children) : undefined;
      const boundExpr = children ? extractBoundExpression(children) : undefined;
      const rootBoundIdent = boundExpr?.split('.')[0];
      const boundProp =
        boundExpr && rootBoundIdent && propNames.has(rootBoundIdent) ? boundExpr : undefined;
      const boundState = boundExpr && stateNames.has(boundExpr) ? boundExpr : undefined;

      const disabledExpr = getExprAttr(opening.attributes, 'disabled');
      const disabledProp = disabledExpr && propNames.has(disabledExpr) ? disabledExpr : undefined;
      const disabledState =
        disabledExpr && stateNames.has(disabledExpr) ? disabledExpr : undefined;

      const role = mapTagToRole(tag, inputType);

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
        });
      } else if (/^[a-z]/.test(tag) && !LAYOUT_TAGS.has(tag)) {
        diagnostics.push({
          code: 'UNSUPPORTED_ELEMENT_ADVANCED',
          severity: 'warning',
          message: `HTML element <${tag}> is outside standard element assertions.`,
        });
      }

      for (const eventName of ['onClick', 'onChange', 'onSubmit'] as const) {
        const handlerExpr = getExprAttr(opening.attributes, eventName);
        if (handlerExpr) {
          const cleanHandler = handlerExpr.replace(/^\(\)\s*=>\s*/, '').replace(/\(\)$/, '');
          interactions.push({
            event: eventName,
            elementTag: tag,
            elementText: textContent ?? resolvedLabel ?? placeholder,
            handlerProp: propNames.has(cleanHandler) ? cleanHandler : undefined,
          });
        }
      }

      if (children) {
        for (const child of children) visit(child, currentLabel);
      }
      return;
    }

    // Detect hook-driven error/loading UI inside JSX expressions
    if (ts.isJsxExpression(node) && node.expression) {
      const expr = node.expression;

      // e.g., {loginMutation.error && <div>Failed to login...</div>}
      if (
        ts.isBinaryExpression(expr) &&
        expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      ) {
        const leftText = expr.left.getText();
        for (const binding of hookBindings) {
          if (
            binding.assignedVar &&
            (leftText === `${binding.assignedVar}.error` ||
              leftText === `${binding.assignedVar}.isError`)
          ) {
            const branch = inspectJsxBranch(expr.right);
            if (branch?.text) {
              binding.errorText = branch.text;
            }
          }
        }
      }

      // e.g., {loginMutation.isPending ? 'Signing in...' : 'Sign In'}
      if (ts.isConditionalExpression(expr)) {
        const condText = expr.condition.getText();
        for (const binding of hookBindings) {
          if (
            binding.assignedVar &&
            (condText === `${binding.assignedVar}.isPending` ||
              condText === `${binding.assignedVar}.isLoading`)
          ) {
            if (ts.isStringLiteral(expr.whenTrue)) {
              binding.loadingText = expr.whenTrue.text;
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, wrappingLabel));
  }

  if (fnNode.body) visit(fnNode.body);

  return { elements, interactions, conditions, lists };
}

function mapTagToRole(tag: string, inputType?: string): ElementModel['role'] | undefined {
  if (/^h[1-6]$/.test(tag)) return 'heading';
  if (tag === 'p') return 'paragraph';
  if (tag === 'button' || tag === 'Button') return 'button';
  if (tag === 'textarea' || tag === 'Textarea') return 'textbox';
  if (tag === 'select' || tag === 'Select') return 'combobox';
  if (tag === 'form') return 'form';
  if (tag === 'input' || tag === 'Input') {
    if (inputType === 'checkbox') return 'checkbox';
    if (inputType === 'submit' || inputType === 'button') return 'button';
    return 'textbox';
  }
  return undefined;
}

function getAttrName(attr: ts.JsxAttribute): string | undefined {
  return ts.isIdentifier(attr.name) ? attr.name.text : undefined;
}

function getStringAttr(attrs: ts.JsxAttributes, name: string): string | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && getAttrName(prop) === name && prop.initializer) {
      if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text;
      if (
        ts.isJsxExpression(prop.initializer) &&
        prop.initializer.expression &&
        ts.isStringLiteral(prop.initializer.expression)
      ) {
        return prop.initializer.expression.text;
      }
    }
  }
  return undefined;
}

function getExprAttr(attrs: ts.JsxAttributes, name: string): string | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && getAttrName(prop) === name && prop.initializer) {
      if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
        return prop.initializer.expression.getText();
      }
    }
  }
  return undefined;
}

function hasBooleanAttr(attrs: ts.JsxAttributes, name: string): boolean {
  return attrs.properties.some(
    (prop) => ts.isJsxAttribute(prop) && getAttrName(prop) === name && !prop.initializer
  );
}

function extractDirectText(children: ts.NodeArray<ts.JsxChild>): string | undefined {
  const parts: string[] = [];
  for (const child of children) {
    if (ts.isJsxText(child)) {
      const trimmed = child.getText().trim();
      if (trimmed) parts.push(trimmed);
    } else if (
      ts.isJsxExpression(child) &&
      child.expression &&
      ts.isConditionalExpression(child.expression) &&
      ts.isStringLiteral(child.expression.whenFalse)
    ) {
      parts.push(child.expression.whenFalse.text);
    }
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function extractBoundExpression(children: ts.NodeArray<ts.JsxChild>): string | undefined {
  for (const child of children) {
    if (ts.isJsxExpression(child) && child.expression) {
      if (ts.isIdentifier(child.expression)) return child.expression.text;
      if (ts.isPropertyAccessExpression(child.expression)) return child.expression.getText();
    }
  }
  return undefined;
}

function inspectJsxBranch(node: ts.Expression): { tag: string; text?: string } | null {
  const unwrapped = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (ts.isJsxElement(unwrapped)) {
    return {
      tag: unwrapped.openingElement.tagName.getText(),
      text: extractDirectText(unwrapped.children),
    };
  }
  if (ts.isJsxSelfClosingElement(unwrapped)) {
    return { tag: unwrapped.tagName.getText() };
  }
  return null;
}