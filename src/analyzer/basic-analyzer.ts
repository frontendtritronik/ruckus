import ts from 'typescript';
import type {
  ComponentModel,
  ConditionModel,
  DependencyModel,
  ElementModel,
  InteractionModel,
  PropModel,
  StateModel,
} from '../model/component-model.js';
import { createDiagnostic, type Diagnostic } from '../model/diagnostic.js';
import { getJsxTagName, linesOf, type ComponentFunction } from './core/ast-utils.js';
import { MODEL_VERSION } from '../model/component-model.js';
import { compoundPartDiagnostic, locateExportedComponent } from './core/component-locator.js';
import { classifyPropSyntax, resolvePropsTypeMembers } from './core/props.js';

/**
 * Basic policy: syntax-only analysis of presentational components. No type resolution,
 * no state or hooks, no external modules; anything beyond headings, paragraphs, buttons,
 * primitive/callback props and `prop && <El/>` is rejected or reported.
 */

const SUPPORTED_BASIC_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'button']);

export function analyzeBasicComponent(sourceFile: ts.SourceFile): ComponentModel {
  const diagnostics: Diagnostic[] = [];
  const dependencies = analyzeBasicImports(sourceFile, diagnostics);

  const component = locateExportedComponent(sourceFile, { requirePascalCase: true, includeDeferredExports: false });
  if (!component) {
    diagnostics.push(
      createDiagnostic(
        'error',
        'MISSING_COMPONENT_EXPORT',
        'No exported React functional component was detected in the file.'
      )
    );
    return emptyModel(sourceFile.fileName, dependencies, diagnostics);
  }
  const compoundPart = compoundPartDiagnostic(sourceFile, component);
  if (compoundPart) diagnostics.push(compoundPart);

  const props = extractBasicProps(component.node, sourceFile, diagnostics);

  const state: StateModel[] = [];
  const effects: string[] = [];
  const body = component.node.body!;
  scanForUnsupportedHooks(body, state, effects, diagnostics);

  const elements: ElementModel[] = [];
  const interactions: InteractionModel[] = [];
  const conditions: ConditionModel[] = [];
  analyzeBasicJsx(body, sourceFile, elements, interactions, conditions, diagnostics);

  return {
    modelVersion: MODEL_VERSION,
    lines: linesOf(component.node),
    name: component.name,
    sourcePath: sourceFile.fileName,
    exportKind: component.exportKind,
    props,
    elements,
    interactions,
    conditions,
    state,
    effects,
    dependencies,
    providers: [],
    asyncFlows: [],
    diagnostics,
    lists: [],
  };
}

function emptyModel(
  sourcePath: string,
  dependencies: DependencyModel[],
  diagnostics: Diagnostic[]
): ComponentModel {
  return {
    modelVersion: MODEL_VERSION,
    name: 'UnknownComponent',
    sourcePath,
    exportKind: 'named',
    props: [],
    elements: [],
    interactions: [],
    conditions: [],
    state: [],
    effects: [],
    dependencies,
    providers: [],
    asyncFlows: [],
    diagnostics,
    lists: [],
  };
}

/** Basic accepts only React and type-only imports. */
function analyzeBasicImports(sourceFile: ts.SourceFile, diagnostics: Diagnostic[]): DependencyModel[] {
  const dependencies: DependencyModel[] = [];
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const mod = stmt.moduleSpecifier.text;
    const isTypeOnly = Boolean(stmt.importClause?.isTypeOnly);
    const isReact = mod === 'react' || mod === 'react/jsx-runtime';
    const specifiers: string[] = [];
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) specifiers.push(el.name.text);
    }

    const supportedInBasic = isTypeOnly || isReact;
    dependencies.push({ source: mod, specifiers, supportedInBasic });
    if (!supportedInBasic) {
      diagnostics.push(
        createDiagnostic(
          'error',
          'UNSUPPORTED_DEPENDENCY_BASIC',
          `Component imports external module "${mod}" which is unsupported in Basic mode. Try --mode intermediate or --mode advanced.`
        )
      );
    }
  }
  return dependencies;
}

function extractBasicProps(
  fnNode: ComponentFunction,
  sourceFile: ts.SourceFile,
  diagnostics: Diagnostic[]
): PropModel[] {
  const firstParam = fnNode.parameters[0];
  if (!firstParam?.type) return [];

  const members = resolvePropsTypeMembers(firstParam.type, sourceFile, 'local');
  if (!members) {
    diagnostics.push(
      createDiagnostic(
        'error',
        'UNSUPPORTED_PROP_TYPE',
        `Unable to statically resolve prop type "${firstParam.type.getText(sourceFile)}" in Basic mode.`
      )
    );
    return [];
  }

  const props: PropModel[] = [];
  for (const member of members) {
    if (!ts.isPropertySignature(member) || !member.name || !member.type) continue;
    const name = member.name.getText(sourceFile);
    const rawType = member.type.getText(sourceFile);
    const kind = classifyPropSyntax(member.type);

    if (kind !== 'primitive' && kind !== 'function') {
      diagnostics.push(
        createDiagnostic(
          'error',
          'UNSUPPORTED_PROP_KIND_BASIC',
          `Prop "${name}: ${rawType}" is not supported in Basic mode. Try --mode intermediate.`
        )
      );
    }
    props.push({ name, type: rawType, required: !member.questionToken, kind, lines: linesOf(member) });
  }
  return props;
}

function scanForUnsupportedHooks(
  node: ts.Node,
  state: StateModel[],
  effects: string[],
  diagnostics: Diagnostic[]
): void {
  const visit = (current: ts.Node): void => {
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression)) {
      const callee = current.expression.text;
      if (callee === 'useState' || callee === 'useReducer') {
        state.push({ name: callee, setterName: '', initialValueExpression: 'unknown', inferredType: 'unknown' });
        diagnostics.push(
          createDiagnostic(
            'error',
            'UNSUPPORTED_STATE_BASIC',
            `Hook "${callee}" requires state analysis, which is unsupported in Basic mode. Try --mode intermediate.`
          )
        );
      } else if (callee === 'useEffect' || callee === 'useLayoutEffect') {
        effects.push(callee);
        diagnostics.push(
          createDiagnostic(
            'error',
            'UNSUPPORTED_EFFECT_BASIC',
            `Hook "${callee}" is unsupported in Basic mode. Try --mode intermediate or --mode advanced.`
          )
        );
      } else if (/^use[A-Z]/.test(callee)) {
        diagnostics.push(
          createDiagnostic(
            'error',
            'UNSUPPORTED_CUSTOM_HOOK_BASIC',
            `Custom hook "${callee}" is unsupported in Basic mode. Try --mode intermediate or --mode advanced.`
          )
        );
      }
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
}

function analyzeBasicJsx(
  body: ts.Node,
  sourceFile: ts.SourceFile,
  elements: ElementModel[],
  interactions: InteractionModel[],
  conditions: ConditionModel[],
  diagnostics: Diagnostic[]
): void {
  const visit = (node: ts.Node): void => {
    // {flag && <Element>...</Element>}
    if (
      ts.isJsxExpression(node) &&
      node.expression &&
      ts.isBinaryExpression(node.expression) &&
      node.expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      const { left, right } = node.expression;
      if (ts.isIdentifier(left) && (ts.isJsxElement(right) || ts.isJsxSelfClosingElement(right))) {
        const childInfo = basicChildrenInfo(right, sourceFile);
        conditions.push({
          kind: 'logical-and',
          conditionProp: left.text,
          renderedTag: getJsxTagName(right),
          renderedText: childInfo.staticText,
          boundProp: childInfo.boundProp,
          lines: linesOf(node),
        });
        return;
      }
    }

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = getJsxTagName(node);
      if (/^[a-z]/.test(tag) && !SUPPORTED_BASIC_TAGS.has(tag)) {
        diagnostics.push(
          createDiagnostic(
            'warning',
            'UNSUPPORTED_ELEMENT_BASIC',
            `Element <${tag}> is outside Basic mode's core element set (headings, paragraphs, buttons).`
          )
        );
      }

      const attrs = ts.isJsxElement(node) ? node.openingElement.attributes.properties : node.attributes.properties;
      const childInfo = basicChildrenInfo(node, sourceFile);
      const role = tag.startsWith('h') ? 'heading' : tag === 'button' ? 'button' : tag === 'p' ? 'paragraph' : undefined;

      let disabledProp: string | undefined;
      let hasDisabledAttr = false;
      for (const attr of attrs) {
        if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
        const value =
          attr.initializer && ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : undefined;

        if (attr.name.text === 'disabled') {
          hasDisabledAttr = true;
          if (value && ts.isIdentifier(value)) disabledProp = value.text;
        }
        if (attr.name.text === 'onClick' && value && ts.isIdentifier(value)) {
          interactions.push({
            event: 'onClick',
            elementTag: tag,
            elementText: childInfo.staticText,
            handlerProp: value.text,
            lines: linesOf(attr),
          });
        }
      }

      elements.push({
        tag,
        role,
        textContent: childInfo.staticText,
        boundProp: childInfo.boundProp,
        hasDisabledAttr,
        disabledProp,
        lines: linesOf(node),
      });
    }

    ts.forEachChild(node, visit);
  };
  visit(body);
}

/** Static text and the (last) `{identifier}` child of an element. */
function basicChildrenInfo(
  node: ts.JsxElement | ts.JsxSelfClosingElement,
  sourceFile: ts.SourceFile
): { staticText?: string; boundProp?: string } {
  if (ts.isJsxSelfClosingElement(node)) return {};
  const texts: string[] = [];
  let boundProp: string | undefined;
  for (const child of node.children) {
    if (ts.isJsxText(child)) {
      const trimmed = child.getText(sourceFile).trim();
      if (trimmed) texts.push(trimmed);
    } else if (ts.isJsxExpression(child) && child.expression && ts.isIdentifier(child.expression)) {
      boundProp = child.expression.text;
    }
  }
  return { staticText: texts.length > 0 ? texts.join(' ') : undefined, boundProp };
}
