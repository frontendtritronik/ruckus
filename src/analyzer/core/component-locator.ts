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

/** Packages whose `Ns.Part` components need their parent part's context. */
const COMPOUND_PACKAGES = /^(@base-ui\/react|@base-ui-components\/react|@radix-ui\/|radix-ui$|@headlessui\/react|@ark-ui\/)/;

/**
 * A component that is one part of a compound UI component (`<SelectPrimitive.Portal>`,
 * `<Dialog.Popup>`) only renders inside its parent part, so a test that renders it alone
 * fails. Such components are refused with the reason instead of producing a failing test.
 */
export function compoundPartDiagnostic(
  sourceFile: ts.SourceFile,
  component: LocatedComponent
): { code: string; severity: 'error'; message: string } | undefined {
  const imports = new Map<string, string>();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    const source = stmt.moduleSpecifier.text;
    if (clause.name) imports.set(clause.name.text, source);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) imports.set(clause.namedBindings.name.text, source);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) imports.set(el.name.text, source);
    }
  }

  const tag = rootJsxTag(sourceFile, component.node, 0);
  if (!tag || !tag.includes('.')) return undefined;
  const [ns, part] = tag.split('.') as [string, string];
  if (/^(Root|Provider)$/.test(part)) return undefined;
  const source = imports.get(ns);
  if (!source || source.startsWith('.')) return undefined;
  const familyInFile = new RegExp(`\\b${ns}\\.Root\\b`).test(sourceFile.getFullText());
  if (!familyInFile && !COMPOUND_PACKAGES.test(source)) return undefined;

  return {
    code: 'COMPOUND_PART_NEEDS_PARENT',
    severity: 'error',
    message: `${component.name} renders <${tag}>, a part of the ${ns} compound component from "${source}" that only works inside its parent <${ns}.Root>. A test that renders it alone fails; test it through a component that renders the whole ${ns}.`,
  };
}

/** The outermost JSX tag a component returns, following components declared in the same file. */
function rootJsxTag(sourceFile: ts.SourceFile, fn: ComponentFunction, depth: number): string | undefined {
  if (!fn.body || depth > 3) return undefined;
  let returned: ts.Expression | undefined;
  if (!ts.isBlock(fn.body)) returned = fn.body;
  else {
    const visit = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression) returned = node.expression;
      if (ts.isFunctionLike(node)) return;
      ts.forEachChild(node, visit);
    };
    fn.body.statements.forEach(visit);
  }
  while (returned && ts.isParenthesizedExpression(returned)) returned = returned.expression;
  if (!returned) return undefined;
  const tag = ts.isJsxElement(returned)
    ? returned.openingElement.tagName.getText()
    : ts.isJsxSelfClosingElement(returned)
      ? returned.tagName.getText()
      : undefined;
  if (!tag || tag.includes('.') || !/^[A-Z]/.test(tag)) return tag;

  // <DialogPortal> → function DialogPortal() { return <DialogPrimitive.Portal … /> }
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === tag) return rootJsxTag(sourceFile, stmt, depth + 1);
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === tag && d.initializer &&
            (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
          return rootJsxTag(sourceFile, d.initializer, depth + 1);
        }
      }
    }
  }
  return tag;
}
