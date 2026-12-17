import ts from 'typescript';
import { MODEL_VERSION, type ComponentModel, type DependencyModel } from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import { compoundPartDiagnostic, locateExportedComponent } from './core/component-locator.js';
import { collectLocalTypeShapes, extractShapedProps, resolvePropsTypeMembers } from './core/props.js';
import { analyzeJsxTree, analyzeStateAndAsync } from './core/rich-analysis.js';
import { isAssetModule, linesOf, runtimeSpecifiers } from './core/ast-utils.js';
import { isDeclaredPackage, resolveRelativeModule } from './module-resolver.js';
import { collectImportMap } from './hook-module-analyzer.js';
import { analyzePageHooks, type PageHookImport } from './page-hooks.js';
import { hookResultFromSource } from './core/hook-return.js';
import type { DeclaredFixtures } from '../config/test-fixtures.js';

/**
 * Intermediate policy: shared rich analysis (props shapes, state, forms, lists, ternaries,
 * one async flow) plus safe rejection of everything that needs Advanced (providers,
 * routers, server-state/store hooks, Context).
 */

const ADVANCED_ONLY_PACKAGES = new Set([
  'react-router',
  'react-router-dom',
  '@tanstack/react-query',
  'react-query',
  'swr',
  'zustand',
  'redux',
  '@reduxjs/toolkit',
  'react-redux',
  'jotai',
  'recoil',
  'mobx',
  'mobx-react',
  'mobx-react-lite',
  'react-i18next',
]);

const QUERY_OR_STORE_MODULE_PATTERN =
  /(?:^|\/)[^/]+\.(?:queries|mutations|store|stores|context|contexts)(?:\.[jt]sx?)?$/i;

const QUERY_OR_STORE_HOOK_PATTERN =
  /^use[A-Z]\w*(?:Query|Mutation|InfiniteQuery|SuspenseQuery|Context|Store|Selector|Dispatch)$/;

const CONTEXT_PROVIDER_LABEL = 'React.useContext';
const contextDiagnostic = (): Diagnostic => ({
  code: 'UNSUPPORTED_PROVIDER_INTERMEDIATE',
  severity: 'error',
  message:
    'React Context (useContext) is not supported in intermediate mode. Re-run with --mode advanced.',
});

export interface IntermediateAnalyzerOptions {
  /** ruckus.json "fixtures": results of mocked page hooks the types cannot describe. */
  fixtures?: DeclaredFixtures;
}

export function analyzeIntermediateComponent(
  sourceFile: ts.SourceFile,
  options: IntermediateAnalyzerOptions = {}
): ComponentModel {
  const diagnostics: Diagnostic[] = [];
  const sourcePath = sourceFile.fileName;

  const localTypes = collectLocalTypeShapes(sourceFile);
  const { dependencies, providers } = analyzeImports(sourceFile, diagnostics);
  const component = locateExportedComponent(sourceFile, { requirePascalCase: false, includeDeferredExports: false });

  if (!component) {
    diagnostics.push({
      code: 'NO_EXPORTED_COMPONENT',
      severity: 'error',
      message: 'No exported React functional component found in file.',
    });
    return {
      modelVersion: MODEL_VERSION,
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
      asyncFlows: [],
      diagnostics,
    };
  }

  const compoundPart = compoundPartDiagnostic(sourceFile, component);
  if (compoundPart) diagnostics.push(compoundPart);

  const props = extractShapedProps(component.node, localTypes, (name, typeText) =>
    diagnostics.push({
      code: 'UNSUPPORTED_PROP_INTERMEDIATE',
      severity: 'error',
      message: `Prop "${name}" uses an unsupported complex type (${typeText}). Simplify the prop contract or use --mode advanced.`,
    }),
    'relative'
  );
  const aliasedProps = aliasedPropsType(component.node, sourceFile);
  if (aliasedProps) {
    diagnostics.push({
      code: 'UNSUPPORTED_PROP_TYPE',
      severity: 'error',
      message: `Props type "${aliasedProps.name}" is imported from "${aliasedProps.source}", a path alias Intermediate does not resolve. Import it by a relative path, or use --mode advanced.`,
    });
  }

  const importedSpecifiers = new Set(dependencies.flatMap((d) => d.specifiers));
  const { state, effects, asyncFlows, contextCalls } = analyzeStateAndAsync(
    component.node,
    importedSpecifiers
  );
  if (contextCalls.length > 0 && !providers.includes(CONTEXT_PROVIDER_LABEL)) {
    providers.push(CONTEXT_PROVIDER_LABEL);
    diagnostics.push(contextDiagnostic());
  }

  // Project hooks are mocked; when the component reads their result, the mock returns the
  // hook's first-render value, read from its own `return { … }` (syntax only, no types).
  // A hook behind a path alias cannot be read without resolving the alias (Advanced), so
  // only a result declared in ruckus.json can mock it.
  const pageHooks = analyzePageHooks(
    component.node,
    localHookImports(sourceFile, dependencies),
    (hook, _call, usage) =>
      hook.moduleFile
        ? hookResultFromSource(hook.moduleFile, hook.importedName, usage)
        : {
            unavailable: `it comes from "${hook.source}", a path alias Intermediate does not resolve, so its source cannot be read.`,
          },
    options.fixtures,
    'use --mode advanced'
  );
  markMemberTagImports(component.node, dependencies);

  const { elements, interactions, conditions, lists } = analyzeJsxTree(
    component.node,
    props,
    state,
    diagnostics,
    {
      ternaryFallbackText: false,
      unsupportedElement: (tag) => ({
        code: 'UNSUPPORTED_ELEMENT_INTERMEDIATE',
        severity: 'warning',
        message: `HTML element <${tag}> is outside standard intermediate element assertions.`,
      }),
    }
  );

  return {
    modelVersion: MODEL_VERSION,
    lines: linesOf(component.node),
    name: component.name,
    sourcePath,
    exportKind: component.exportKind,
    props,
    elements,
    interactions,
    conditions,
    lists,
    state,
    effects,
    dependencies,
    providers,
    asyncFlows,
    diagnostics,
    pageHooks: pageHooks.length > 0 ? pageHooks : undefined,
  };
}

/**
 * Hooks imported from project files. Relative modules are mocked whole already; a hook from
 * an aliased module (`@/hooks/useRouter`: a bare specifier that package.json does not
 * declare) gets its own partial mock, so the rest of that module stays real.
 */
function localHookImports(sourceFile: ts.SourceFile, dependencies: DependencyModel[]): PageHookImport[] {
  const importMap = collectImportMap(sourceFile);
  const hooks: PageHookImport[] = [];
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.importClause?.isTypeOnly) continue;
    const source = stmt.moduleSpecifier.text;
    const relative = source.startsWith('.');
    if (!relative && isDeclaredPackage(source, sourceFile.fileName)) continue;
    const moduleFile = relative ? resolveRelativeModule(source, sourceFile.fileName) : undefined;
    if (relative && !moduleFile) continue;
    const specifiers = runtimeSpecifiers(stmt);
    const hookSpecs = specifiers.filter((s) => /^use[A-Z0-9]/.test(s) && s !== stmt.importClause?.name?.text);
    if (hookSpecs.length === 0) continue;
    if (!relative) {
      dependencies.push({ source, specifiers: hookSpecs, supportedInBasic: false, local: true, partialMock: true });
    }
    for (const spec of hookSpecs) {
      hooks.push({ localName: spec, importedName: importMap.get(spec)?.importedName ?? spec, source, moduleFile });
    }
  }
  return hooks;
}

function analyzeImports(
  sourceFile: ts.SourceFile,
  diagnostics: Diagnostic[]
): { dependencies: DependencyModel[]; providers: string[] } {
  const dependencies: DependencyModel[] = [];
  const providers: string[] = [];

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.importClause?.isTypeOnly) continue;

    const source = stmt.moduleSpecifier.text;
    const specifiers = runtimeSpecifiers(stmt);

    // All named specifiers were `type`-only: no runtime dependency
    if (stmt.importClause && specifiers.length === 0) continue;

    if (source === 'react') {
      if (specifiers.includes('useContext')) {
        providers.push(CONTEXT_PROVIDER_LABEL);
        diagnostics.push(contextDiagnostic());
      }
      continue;
    }

    if (ADVANCED_ONLY_PACKAGES.has(source)) {
      providers.push(source);
      diagnostics.push({
        code: 'UNSUPPORTED_DEPENDENCY_INTERMEDIATE',
        severity: 'error',
        message: `Dependency "${source}" requires provider/store orchestration. Re-run with --mode advanced.`,
      });
      continue;
    }

    const advancedHooks = specifiers.filter((s) => QUERY_OR_STORE_HOOK_PATTERN.test(s));
    if (QUERY_OR_STORE_MODULE_PATTERN.test(source) || advancedHooks.length > 0) {
      const label = advancedHooks.length > 0 ? advancedHooks.join(', ') : source;
      providers.push(label);
      diagnostics.push({
        code: 'UNSUPPORTED_QUERY_HOOK_INTERMEDIATE',
        severity: 'error',
        message: `Server-state or store hook "${label}" from "${source}" is not supported in intermediate mode. Re-run with --mode advanced.`,
      });
      continue;
    }

    // Images, styles and other assets are data, not behavior: keep them real
    if (isAssetModule(source)) continue;

    if (source.startsWith('.')) {
      dependencies.push({
        source,
        specifiers,
        supportedInBasic: false,
        defaultSpecifier: stmt.importClause?.name?.text,
      });
    }
  }

  return { dependencies, providers };
}

/**
 * `<BreadcrumbContext.Provider>`: an import rendered through a member tag (a context or a
 * compound component) must stay real in the mock, because a vi.fn() has no `.Provider`.
 */
function markMemberTagImports(componentNode: ts.Node, dependencies: DependencyModel[]): void {
  const objects = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      let tag: ts.Node = node.tagName;
      while (ts.isPropertyAccessExpression(tag)) tag = tag.expression;
      if (tag !== node.tagName && ts.isIdentifier(tag)) objects.add(tag.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(componentNode.getSourceFile());
  for (const dep of dependencies) {
    const real = dep.specifiers.filter((s) => objects.has(s));
    if (real.length > 0) dep.keepReal = real;
  }
}

/** `({ title }: CardProps)` with `import type { CardProps } from '@/types'`: unreadable without alias resolution. */
function aliasedPropsType(
  componentNode: ts.SignatureDeclarationBase,
  sourceFile: ts.SourceFile
): { name: string; source: string } | undefined {
  const typeNode = componentNode.parameters[0]?.type;
  if (!typeNode || !ts.isTypeReferenceNode(typeNode) || !ts.isIdentifier(typeNode.typeName)) return undefined;
  if (resolvePropsTypeMembers(typeNode, sourceFile, 'relative')) return undefined;
  const name = typeNode.typeName.text;
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || !bindings.elements.some((e) => e.name.text === name)) continue;
    const source = stmt.moduleSpecifier.text;
    return source.startsWith('.') || isDeclaredPackage(source, sourceFile.fileName) ? undefined : { name, source };
  }
  return undefined;
}
