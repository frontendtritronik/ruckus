import ts from 'typescript';
import type { ComponentModel, DependencyModel } from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import { compoundPartDiagnostic, locateExportedComponent } from './core/component-locator.js';
import { collectLocalTypeShapes, extractShapedProps } from './core/props.js';
import { analyzeJsxTree, analyzeStateAndAsync } from './core/rich-analysis.js';
import { isAssetModule, runtimeSpecifiers } from './core/ast-utils.js';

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

export function analyzeIntermediateComponent(sourceFile: ts.SourceFile): ComponentModel {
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
    })
  );

  const importedSpecifiers = new Set(dependencies.flatMap((d) => d.specifiers));
  const { state, effects, asyncFlows, contextCalls } = analyzeStateAndAsync(
    component.node,
    importedSpecifiers
  );
  if (contextCalls.length > 0 && !providers.includes(CONTEXT_PROVIDER_LABEL)) {
    providers.push(CONTEXT_PROVIDER_LABEL);
    diagnostics.push(contextDiagnostic());
  }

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
  };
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
