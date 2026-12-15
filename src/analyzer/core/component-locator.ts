import ts from 'typescript';
import type { ExportKind } from '../../model/component-model.js';
import { hasModifier, type ComponentFunction } from './ast-utils.js';

export interface LocatedComponent {
  name: string;
  exportKind: ExportKind;
  node: ComponentFunction;
}

export interface LocateOptions {
  /** Only accept PascalCase names (React component convention). */
  requirePascalCase: boolean;
  /** Also accept components exported later via `export { X }` (Advanced only, for now). */
  includeDeferredExports: boolean;
}

/**
 * Finds the exported function component of a module. Supported shapes:
 *   export function X() {}            export default function X() {}
 *   export const X = () => {}         const X = () => {}; export default X;
 *   function X() {}; export { X };   (when includeDeferredExports)
 */
export function locateExportedComponent(
  sourceFile: ts.SourceFile,
  options: LocateOptions
): LocatedComponent | undefined {
  const accepts = (name: string): boolean => !options.requirePascalCase || /^[A-Z]/.test(name);

  let defaultExportName: string | undefined;
  const deferredNamedExports: string[] = [];
  const localFunctions = new Map<string, ComponentFunction>();

  for (const stmt of sourceFile.statements) {
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals && ts.isIdentifier(stmt.expression)) {
      defaultExportName = stmt.expression.text;
    }

    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        deferredNamedExports.push(el.propertyName?.text ?? el.name.text);
      }
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      localFunctions.set(stmt.name.text, stmt);
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword) && accepts(stmt.name.text)) {
        return {
          name: stmt.name.text,
          exportKind: hasModifier(stmt, ts.SyntaxKind.DefaultKeyword) ? 'default' : 'named',
          node: stmt,
        };
      }
    }

    if (ts.isVariableStatement(stmt)) {
      const exported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          localFunctions.set(decl.name.text, decl.initializer);
          if (exported && accepts(decl.name.text)) {
            return { name: decl.name.text, exportKind: 'named', node: decl.initializer };
          }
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

  for (const name of options.includeDeferredExports ? deferredNamedExports : []) {
    const fn = localFunctions.get(name);
    if (fn && accepts(name)) return { name, exportKind: 'named', node: fn };
  }

  return undefined;
}

/** Body to analyze: block or concise arrow expression. */
export function componentBody(node: ComponentFunction): ts.Node | undefined {
  return node.body;
}
