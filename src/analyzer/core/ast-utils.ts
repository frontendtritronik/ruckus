import ts from 'typescript';
import type { ElementModel, StateModel } from '../../model/component-model.js';

/** Structural tags that never produce assertions and never warn. */
export const LAYOUT_TAGS = new Set([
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

export type ComponentFunction = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return Boolean(
    ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === kind)
  );
}

export function getJsxTagName(node: ts.JsxElement | ts.JsxSelfClosingElement): string {
  return ts.isJsxElement(node) ? node.openingElement.tagName.getText() : node.tagName.getText();
}

export function getAttrName(attr: ts.JsxAttribute): string | undefined {
  return ts.isIdentifier(attr.name) ? attr.name.text : undefined;
}

/** `attr="x"` or `attr={'x'}` */
/** 1-based line span of a node, for scenario evidence. */
export function linesOf(node: ts.Node): { start: number; end: number } {
  const sf = node.getSourceFile();
  return {
    start: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    end: sf.getLineAndCharacterOfPosition(node.end).line + 1,
  };
}

export function getStringAttr(attrs: ts.JsxAttributes, name: string): string | undefined {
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

/** Source text of `attr={expr}` */
export function getExprAttr(attrs: ts.JsxAttributes, name: string): string | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && getAttrName(prop) === name && prop.initializer) {
      if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
        return prop.initializer.expression.getText();
      }
    }
  }
  return undefined;
}

/** `<button disabled>` (attribute without a value) */
export function hasBooleanAttr(attrs: ts.JsxAttributes, name: string): boolean {
  return attrs.properties.some(
    (prop) => ts.isJsxAttribute(prop) && getAttrName(prop) === name && !prop.initializer
  );
}

/**
 * Joined static JSX text of direct children. With `ternaryFallback`, a child like
 * `{isPending ? 'Signing in...' : 'Sign In'}` contributes its idle (false-branch) label.
 */
export function extractDirectText(
  children: ts.NodeArray<ts.JsxChild>,
  ternaryFallback = false
): string | undefined {
  const parts: string[] = [];
  for (const child of children) {
    if (ts.isJsxText(child)) {
      // JSX joins text lines with a single space, as the DOM (and Testing Library) sees it
      const trimmed = child.getText().trim().replace(/\s*\n\s*/g, ' ');
      if (trimmed) parts.push(trimmed);
    } else if (
      ternaryFallback &&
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

/** First `{ident}` or `{obj.field}` child expression. */
export function extractBoundExpression(children: ts.NodeArray<ts.JsxChild>): string | undefined {
  for (const child of children) {
    if (ts.isJsxExpression(child) && child.expression) {
      if (ts.isIdentifier(child.expression)) return child.expression.text;
      if (ts.isPropertyAccessExpression(child.expression)) return child.expression.getText();
    }
  }
  return undefined;
}

export interface JsxBranchInfo {
  tag: string;
  text?: string;
  boundIdent?: string;
}

/** Tag/text of a `cond && <X/>` or ternary branch when it is a single JSX element. */
export function inspectJsxBranch(node: ts.Expression): JsxBranchInfo | null {
  const unwrapped = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (ts.isJsxElement(unwrapped)) {
    // `<p>Retrieving {title}...</p>`: the literal text alone is not what is on screen
    const meaningful = unwrapped.children.filter((c) => !(ts.isJsxText(c) && c.getText().trim() === ''));
    const mixed = meaningful.some((c) => ts.isJsxText(c)) && meaningful.some((c) => ts.isJsxExpression(c));
    return {
      tag: unwrapped.openingElement.tagName.getText(),
      text: mixed ? undefined : extractDirectText(unwrapped.children),
      boundIdent: mixed ? undefined : extractBoundExpression(unwrapped.children),
    };
  }
  if (ts.isJsxSelfClosingElement(unwrapped)) {
    return { tag: unwrapped.tagName.getText() };
  }
  return null;
}

const BUTTON_TAGS = new Set(['button', 'Button']);

/**
 * Visible message text for a conditional branch: a string literal, or the first non-button
 * element with direct text (so `<div><p>Failed</p><button>Retry</button></div>` → "Failed").
 * Buttons are never treated as status messages.
 */
export function branchMessageText(node: ts.Node): string | undefined {
  const unwrapped = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text || undefined;
  }

  let found: string | undefined;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(n)) {
      if (BUTTON_TAGS.has(n.openingElement.tagName.getText())) return;
      const text = extractDirectText(n.children);
      if (text) {
        found = text;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(unwrapped);
  return found;
}

export function collectItemPropertyAccesses(body: ts.ConciseBody, itemVar: string): string[] {
  const fields = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === itemVar
    ) {
      fields.add(n.name.text);
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return Array.from(fields);
}

export function extractRootJsxTag(body: ts.ConciseBody): string | undefined {
  let foundTag: string | undefined;
  const walk = (n: ts.Node): void => {
    if (foundTag) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
      foundTag = getJsxTagName(n);
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return foundTag;
}

export function mapTagToRole(tag: string, inputType?: string): ElementModel['role'] | undefined {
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

export function inferStateType(initArg: ts.Expression | undefined): StateModel['inferredType'] {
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

/** Default, named (non-`type`) and namespace import names. */
/**
 * Imports the bundler turns into data rather than code (images, fonts, media, styles, JSON,
 * `?url` / `?raw` queries). They are never mocked: Vitest resolves them like Vite does.
 */
const ASSET_MODULE =
  /\.(?:css|scss|sass|less|styl|pcss|png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?|mp4|webm|ogg|mp3|wav|flac|aac|woff2?|ttf|otf|eot|json|txt|md|html)$|\?(?:url|raw|inline|worker)\b/i;

export function isAssetModule(source: string): boolean {
  return ASSET_MODULE.test(source);
}

export function runtimeSpecifiers(stmt: ts.ImportDeclaration): string[] {
  const specifiers: string[] = [];
  const clause = stmt.importClause;
  if (clause?.name) specifiers.push(clause.name.text);
  if (clause?.namedBindings) {
    if (ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (!el.isTypeOnly) specifiers.push(el.name.text);
      }
    } else if (ts.isNamespaceImport(clause.namedBindings)) {
      specifiers.push(clause.namedBindings.name.text);
    }
  }
  return specifiers;
}

/** `item.x` rendered as a JSX text child (`<li>{item.label}</li>`), in source order. */
export function collectItemDisplayFields(body: ts.ConciseBody, itemVar: string): string[] {
  const fields: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isJsxExpression(node) &&
      node.expression &&
      (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
    ) {
      let e: ts.Expression = node.expression;
      while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
      if (
        ts.isPropertyAccessExpression(e) &&
        ts.isIdentifier(e.expression) &&
        e.expression.text === itemVar &&
        !fields.includes(e.name.text)
      ) {
        fields.push(e.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return fields;
}
