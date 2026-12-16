import ts from 'typescript';

/** Literal values read from source code, shared by the analyzers and the visibility checks. */

export const UNKNOWN: unique symbol = Symbol('unknown');
export type Value = unknown;

/** A value that exists and is truthy but whose content is not modeled (a function, an Error...). */
export const OPAQUE = Object.freeze({ opaque: true });
/** Objects whose unlisted keys are unknown rather than undefined. */
export const PARTIAL = new WeakSet<object>();

export function partialObject(values: Record<string, Value>): Record<string, Value> {
  const obj = { ...values };
  PARTIAL.add(obj);
  return obj;
}

/** The value of a literal expression; functions, mocks and errors are opaque but truthy. */
export function literalValue(node: ts.Expression): Value {
  if (ts.isParenthesizedExpression(node)) return literalValue(node.expression);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return literalValue(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isIdentifier(node) && node.text === 'undefined') return undefined;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((e) => literalValue(e));
  if (ts.isObjectLiteralExpression(node)) {
    const obj: Record<string, Value> = {};
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        obj[prop.name.text] = literalValue(prop.initializer);
      } else if (ts.isShorthandPropertyAssignment(prop) || ts.isSpreadAssignment(prop)) {
        PARTIAL.add(obj);
      } else if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name)) {
        obj[prop.name.text] = OPAQUE;
      }
    }
    return obj;
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isNewExpression(node)) return OPAQUE;
  if (ts.isCallExpression(node) && /^vi\.fn\b/.test(node.expression.getText())) return OPAQUE;
  return UNKNOWN;
}

