import * as fs from 'node:fs';
import type { ComponentModel } from '../model/component-model.js';
import type { SetupModel } from '../model/test-model.js';
import ts from 'typescript';
import { isDeclaredPackage, resolveWithin, type ModuleReach } from '../analyzer/module-resolver.js';

/**
 * Browser APIs jsdom does not implement. A component that constructs one, directly
 * (`new ResizeObserver(check)`) or through a UI package it renders (Radix measures elements
 * with ResizeObserver), crashes on render. The test then installs an inert stub when the
 * environment has none. The stub never fires, so layout-driven UI keeps its initial state.
 */
/** `packagesOnly`: needed for the package, not for a `new X()` in the project's code. */
const STUBS: Array<{ api: string; statement: string; packages?: RegExp; packagesOnly?: boolean; unfollowedModule?: RegExp }> = [
  {
    api: 'ResizeObserver',
    statement: '(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };',
    packages: /^(?:radix-ui|@radix-ui\/|cmdk$|vaul$|@floating-ui\/|recharts$|@tanstack\/react-virtual$|input-otp$|embla-carousel)/,
  },
  {
    // vaul's drawer reads the computed `transform` when a press ends; a browser reports
    // "none", jsdom an empty string, which vaul then calls .match() on
    api: 'computed transform',
    statement:
      "if (!(window.getComputedStyle as any).ruckusTransform) { const computed = window.getComputedStyle; window.getComputedStyle = Object.assign((el: Element, pseudo?: string | null) => { const style = computed.call(window, el, pseudo); if (!style.transform) Object.defineProperty(style, 'transform', { value: 'none', configurable: true }); return style; }, { ruckusTransform: true }) as unknown as typeof window.getComputedStyle; }",
    packages: /^vaul$/,
    packagesOnly: true,
    // Intermediate does not follow `@/components/ui/drawer`: shadcn/ui's name for its vaul
    // drawer. The stub only turns an empty computed transform into "none", so a wrong guess
    // changes nothing.
    unfollowedModule: /(^|\/)drawer$/i,
  },
  {
    api: 'IntersectionObserver',
    statement:
      '(globalThis as any).IntersectionObserver ??= class { root = null; rootMargin = ""; thresholds = []; observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };',
  },
];

/**
 * Project files the component renders, followed through local imports (bounded). Barrels
 * (`@/components`) re-export many files before the ones a page renders.
 */
const MAX_FILES = 200;

/**
 * Stubs for the browser APIs the component's files construct (`new ResizeObserver`) or whose
 * UI packages need them. Imports are followed as far as the mode may resolve them:
 * Intermediate follows relative paths, Advanced also tsconfig aliases.
 */
export function browserApiStubs(component: ComponentModel, reach: ModuleReach): SetupModel[] {
  const constructed = new Set<string>();
  const packages = new Set<string>();
  /** Project imports this mode may not follow (aliases in Intermediate). */
  const unfollowed = new Set<string>();
  const seen = new Set<string>();
  const queue = [component.sourcePath];
  while (queue.length > 0 && seen.size < MAX_FILES) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    let sf: ts.SourceFile;
    try {
      const kind = /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true, kind);
    } catch {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) constructed.add(node.expression.text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    for (const stmt of sf.statements) {
      const isImport = ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly;
      const isReexport = ts.isExportDeclaration(stmt) && !stmt.isTypeOnly;
      if (!isImport && !isReexport) continue;
      const specifierNode = (stmt as ts.ImportDeclaration | ts.ExportDeclaration).moduleSpecifier;
      if (!specifierNode || !ts.isStringLiteral(specifierNode)) continue;
      const specifier = specifierNode.text;
      const local = resolveWithin(reach, specifier, file);
      if (local) {
        if (/\.[cm]?[jt]sx?$/.test(local) && !/\.d\.ts$/.test(local)) queue.push(local);
      } else if (!specifier.startsWith('.') && isDeclaredPackage(specifier, file)) {
        packages.add(specifier);
      } else if (reach !== 'project') {
        unfollowed.add(specifier);
      }
    }
  }
  return STUBS.filter(
    ({ api, packages: users, packagesOnly, unfollowedModule }) =>
      (!packagesOnly && constructed.has(api)) ||
      (users && [...packages].some((p) => users.test(p))) ||
      (unfollowedModule && [...unfollowed].some((m) => unfollowedModule.test(m)))
  ).map(({ api, statement }) => ({ statement: `${statement} // jsdom has no ${api}` }));
}
