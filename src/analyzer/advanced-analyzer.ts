import * as path from 'node:path';
import ts from 'typescript';
import type { TestProviderDefinition } from '../config/test-providers.js';
import type {
  ComponentModel,
  DependencyModel,
  DataConstraint,
  DescendantHookModel,
  FixtureModel,
  NavigationModel,
  HookBindingKind,
  HookBindingModel,
  ProviderKind,
  ProviderRequirementModel,
} from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import { isAssetModule, runtimeSpecifiers, type ComponentFunction } from './core/ast-utils.js';
import { compoundPartDiagnostic, locateExportedComponent } from './core/component-locator.js';
import { collectLocalTypeShapes, extractShapedProps } from './core/props.js';
import { analyzeJsxTree, analyzeStateAndAsync } from './core/rich-analysis.js';
import {
  analyzeHookModule,
  collectImportMap,
  parseModule,
  findRequestFunctionNames,
  resolveRequestFunctions,
  type HookModuleAnalysis,
  type ImportedBinding,
} from './hook-module-analyzer.js';
import { resolveLocalModule } from './module-resolver.js';
import { analyzeNavigations } from './navigation-analysis.js';
import { TypeFixtures } from './type-fixtures.js';
import { analyzeResultFlow } from './hook-module-analyzer.js';
import { satisfiesConstraints, describeConstraints } from './core/fixture-value.js';
import type { DeclaredFixtures } from '../config/test-fixtures.js';

/**
 * Advanced policy: everything Intermediate analyzes (same shared core, nothing rejected
 * for being stateful or connected) plus classification of application dependencies —
 * router, TanStack Query, stores, i18n, Context and custom hooks followed into their
 * modules — into hook bindings with integration-test information.
 */

const ROUTER_PACKAGES = new Set(['react-router', 'react-router-dom', '@tanstack/react-router']);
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
const FORM_PACKAGE = 'react-hook-form';
/** react-hook-form hooks that read the form from <FormProvider> unless given `control`. */
const FORM_CONTEXT_HOOKS = new Set(['useFormContext', 'useController', 'useWatch', 'useFormState', 'useFieldArray']);
/**
 * Packages whose hooks work without any provider above them: they run for real in every
 * mode and need no ruckus.json declaration. Subpaths are included ("@base-ui/react/use-render").
 */
const PROVIDER_FREE_PACKAGES = [
  '@base-ui/react',
  '@tanstack/react-table',
  '@tanstack/react-virtual',
  'react-dom',
  'react-day-picker',
  'sonner',
  'i18next',
  'lucide-react',
];
const isProviderFreePackage = (source: string): boolean =>
  PROVIDER_FREE_PACKAGES.some((p) => source === p || source.startsWith(`${p}/`));

const SERVER_STATE_PACKAGE_HOOKS = new Set([
  'useQuery',
  'useSuspenseQuery',
  'useInfiniteQuery',
  'useSuspenseInfiniteQuery',
  'useMutation',
]);
const QUERY_HOOK_PATTERN = /^use[A-Z]\w*(?:Query|InfiniteQuery|SuspenseQuery)$/;
const MUTATION_HOOK_PATTERN = /^use[A-Z]\w*Mutation$/;
const STORE_OR_SESSION_HOOK_PATTERN = /^use[A-Z]\w*(?:Store|Session|Auth|Context|Selector|Dispatch)$/;

export interface AdvancedAnalyzerOptions {
  /** Providers declared in ruckus.json `testProviders`; they take precedence over built-in handling. */
  testProviders?: TestProviderDefinition[];
  /** Data fixtures declared in ruckus.json `fixtures`; they take precedence over type-built ones. */
  fixtures?: DeclaredFixtures;
}

export function analyzeAdvancedComponent(
  sourceFile: ts.SourceFile,
  options: AdvancedAnalyzerOptions = {}
): ComponentModel {
  const diagnostics: Diagnostic[] = [];
  const sourcePath = sourceFile.fileName;
  const localTypes = collectLocalTypeShapes(sourceFile);
  const importMap = collectImportMap(sourceFile);

  const imports = analyzeAdvancedImports(sourceFile, importMap, options.testProviders ?? []);
  const { dependencies, providers, providerRequirements, hookSourceMap } = imports;
  for (const hook of imports.unclassifiedHooks) {
    diagnostics.push({
      code: 'LOCAL_HOOK_NOT_CLASSIFIED',
      severity: 'warning',
      message: `Custom hook "${hook}" does not match a supported pattern (TanStack Query hook, Zustand store, Context); it is left unmocked. If it needs a provider, declare it in ruckus.json "testProviders".`,
    });
  }
  for (const { source, hooks } of imports.unregisteredPackageHooks) {
    diagnostics.push({
      code: 'PACKAGE_HOOK_NOT_REGISTERED',
      severity: 'warning',
      message: `${hooks.map((h) => `"${h}"`).join(', ')} from "${source}" ${hooks.length > 1 ? 'are' : 'is'} not a known provider hook and ${hooks.length > 1 ? 'run' : 'runs'} unmocked without a provider. If ${hooks.length > 1 ? 'they need' : 'it needs'} one, declare "${source}" in ruckus.json "testProviders".`,
    });
  }

  const component = locateExportedComponent(sourceFile, { requirePascalCase: false, includeDeferredExports: true });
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
      providerRequirements,
      hookBindings: [],
      asyncFlows: [],
      diagnostics,
    };
  }

  const compoundPart = compoundPartDiagnostic(sourceFile, component);
  if (compoundPart) diagnostics.push(compoundPart);

  const props = extractShapedProps(component.node, localTypes, (name, typeText) =>
    diagnostics.push({
      code: 'UNSUPPORTED_PROP_ADVANCED',
      severity: 'warning',
      message: `Prop "${name}" uses a complex type (${typeText}); falling back to default placeholder.`,
    })
  );

  const hookBindings = collectHookBindings(component.node, hookSourceMap, importMap, sourcePath);

  const importedSpecifiers = new Set(dependencies.flatMap((d) => d.specifiers));
  const { state, effects, asyncFlows, contextCalls } = analyzeStateAndAsync(
    component.node,
    importedSpecifiers
  );
  if (
    contextCalls.some((c) => c === 'useContext' || c === 'React.useContext') &&
    !providers.includes('react')
  ) {
    providers.push('react');
    providerRequirements.push({ kind: 'context', sourcePackage: 'react', hooksUsed: ['useContext'] });
  }
  // Server-state hooks are async flows too (planners handle them through their bindings)
  for (const binding of hookBindings) {
    if (binding.kind === 'mutation') asyncFlows.push({ trigger: 'submit', sourceDependency: binding.hookName });
    if (binding.kind === 'query') asyncFlows.push({ trigger: 'mount', sourceDependency: binding.hookName });
  }

  const { elements, interactions, conditions, lists } = analyzeJsxTree(
    component.node,
    props,
    state,
    diagnostics,
    {
      ternaryFallbackText: true,
      hookBindings,
      unsupportedElement: (tag) => ({
        code: 'UNSUPPORTED_ELEMENT_ADVANCED',
        severity: 'warning',
        message: `HTML element <${tag}> is outside standard element assertions.`,
      }),
    }
  );

  const navigations = analyzeNavigations(component.node, hookBindings);
  attachFixtures(sourcePath, hookBindings, navigations, options.fixtures ?? {});

  const descendants = collectDescendants(
    sourceFile,
    component.node,
    importMap,
    options.testProviders ?? []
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
    providerRequirements,
    hookBindings,
    asyncFlows,
    diagnostics,
    descendantHooks: descendants.hooks,
    descendantProviderRequirements: descendants.providerRequirements,
    navigations: navigations.length > 0 ? navigations : undefined,
  };
}

function declared(fixtures: DeclaredFixtures, name: string): FixtureModel | undefined {
  if (!(name in fixtures)) return undefined;
  const value = fixtures[name];
  return { value, source: 'config', nonNullable: value !== null && value !== undefined };
}

/**
 * Sample data for success, empty and navigation scenarios: what each query/mutation hook
 * returns (unit) and what each request function resolves to (integration). ruckus.json
 * "fixtures" first, then the TypeScript types.
 */
function attachFixtures(
  componentFile: string,
  bindings: HookBindingModel[],
  navigations: NavigationModel[],
  fixtures: DeclaredFixtures
): void {
  const serverState = bindings.filter((b) => b.kind === 'query' || b.kind === 'mutation');
  if (serverState.length === 0) return;
  const types = new TypeFixtures(componentFile);

  const hookData = (b: HookBindingModel, constraints: DataConstraint[] = []): FixtureModel => {
    const integ = b.integration;
    const fromConfig =
      declared(fixtures, b.hookName) ??
      (integ?.passthrough && integ.networkBoundaries.length === 1
        ? declared(fixtures, integ.networkBoundaries[0]!.exportName)
        : undefined);
    if (fromConfig) return fromConfig;
    if (integ?.moduleKind === 'server-state' && integ.moduleFile) {
      return types.hookData(integ.moduleFile, b.importedName ?? b.hookName, constraints);
    }
    if (b.callSpan) return types.callDataAt(componentFile, b.callSpan[0], b.callSpan[1], `${b.hookName}(…)`, constraints);
    return { unavailable: `"${b.hookName}" could not be followed to its request.` };
  };

  for (const b of serverState) {
    b.dataFixture = hookData(b);
    for (const ref of b.integration?.networkBoundaries ?? []) {
      ref.response = declared(fixtures, ref.exportName) ?? types.functionResult(ref.moduleFile, ref.exportName);
    }
  }

  for (const nav of navigations) {
    const after = nav.afterMutation;
    if (!after) continue;
    const b = bindings.find((x) => x.hookName === after.hookName);
    if (!b) continue;
    const condition = describeConstraints(after.via === 'onSuccess' ? 'data' : 'result', after.constraints);

    const data = hookData(b, after.constraints);
    after.data =
      data.value !== undefined && data.source === 'config' && !satisfiesConstraints(data.value, after.constraints)
        ? { unavailable: `the declared fixture for "${b.hookName}" does not satisfy ${condition}.` }
        : data;

    const refs = b.integration?.networkBoundaries ?? [];
    if (refs.length !== 1) {
      after.response = { unavailable: `"${b.hookName}" does not call exactly one request function.` };
      continue;
    }
    const ref = refs[0]!;
    const fromConfig = declared(fixtures, ref.exportName);
    if (b.integration?.passthrough) {
      after.response = fromConfig
        ? satisfiesConstraints(fromConfig.value, after.constraints)
          ? fromConfig
          : { unavailable: `the declared fixture for "${ref.exportName}" does not satisfy ${condition}.` }
        : types.functionResult(ref.moduleFile, ref.exportName, after.constraints);
    } else if (fromConfig) {
      // The developer's response is trusted to be the one that reaches the navigation
      after.response = fromConfig;
    } else {
      after.response = {
        unavailable: `the result of ${ref.exportName} passes through ${b.integration?.transformedBy ?? 'a transform'} before the component sees it, so no response can be chosen that leads to ${nav.callText}${condition ? ` (when ${condition})` : ''}. Declare one in ruckus.json "fixtures" under "${ref.exportName}".`,
      };
    }
  }
}

const MAX_DESCENDANT_DEPTH = 4;
const MAX_DESCENDANT_FILES = 40;

/**
 * Child components the target renders (`<TwoFactorToggle />`, `<Dialog.Root>`), followed
 * through project imports a few levels down. Their hooks run inside the target's test, so
 * unit tests must mock them and integration tests must provide for them. Whole child files
 * are scanned: a file's other components are often rendered by the ones that are used.
 */
function collectDescendants(
  targetFile: ts.SourceFile,
  targetNode: ComponentFunction,
  targetImports: Map<string, ImportedBinding>,
  testProviders: TestProviderDefinition[]
): { hooks: DescendantHookModel[]; providerRequirements: ProviderRequirementModel[] } {
  const hooks: DescendantHookModel[] = [];
  const providerRequirements: ProviderRequirementModel[] = [];
  const visited = new Set<string>([path.resolve(targetFile.fileName)]);
  const queue: Array<{ file: string; root: ts.Node; imports: Map<string, ImportedBinding>; depth: number }> = [
    { file: targetFile.fileName, root: targetNode, imports: targetImports, depth: 0 },
  ];

  while (queue.length > 0) {
    const { file, root, imports, depth } = queue.shift()!;
    if (depth >= MAX_DESCENDANT_DEPTH) continue;

    for (const tag of renderedComponentTags(root)) {
      const imported = imports.get(tag);
      if (!imported || isAssetModule(imported.source)) continue;
      const childFile = resolveLocalModule(imported.source, file);
      if (!childFile || visited.has(childFile) || visited.size > MAX_DESCENDANT_FILES) continue;
      visited.add(childFile);
      const childSf = parseModule(childFile);
      if (!childSf) continue;

      const childImportMap = collectImportMap(childSf);
      const childImports = analyzeAdvancedImports(childSf, childImportMap, testProviders);
      providerRequirements.push(...childImports.providerRequirements);

      const bound = collectHookBindings(childSf, childImports.hookSourceMap, childImportMap, childFile);
      for (const [hookName, info] of childImports.hookSourceMap) {
        // Every call of the hook in the file, merged; a hook called without assignment still counts
        const calls = bound.filter((b) => b.hookName === hookName);
        const binding: HookBindingModel = calls[0] ?? bindingFromImport(hookName, info);
        const destructured = new Set(calls.flatMap((b) => b.destructuredProps ?? []));
        if (destructured.size > 0) binding.destructuredProps = [...destructured];
        const sibling = childImports.dependencies.find((d) => d.source === info.source);
        hooks.push({
          ...binding,
          fromFile: childFile,
          moduleFile: info.moduleAnalysis?.moduleFile ?? resolveLocalModule(info.source, childFile),
          siblingSpecifiers: sibling?.specifiers ?? [hookName],
          exportName: childImportMap.get(hookName)?.importedName ?? hookName,
        });
      }

      queue.push({ file: childFile, root: childSf, imports: childImportMap, depth: depth + 1 });
    }
  }
  return { hooks, providerRequirements };
}

/** JSX tag names that refer to components (`Foo`, root `Dialog` of `Dialog.Content`). */
function renderedComponentTags(root: ts.Node): Set<string> {
  const tags = new Set<string>();
  const walk = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = node.tagName.getText().split('.')[0]!;
      if (/^[A-Z]/.test(name)) tags.add(name);
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return tags;
}

function bindingFromImport(hookName: string, info: HookImportInfo): HookBindingModel {
  const binding: HookBindingModel = { hookName, source: info.source, kind: info.kind };
  if (info.customProvider) binding.customProvider = info.customProvider;
  const m = info.moduleAnalysis;
  binding.integration = m
    ? {
        moduleFile: m.moduleFile,
        moduleKind: m.kind,
        networkBoundaries: m.networkBoundaries,
        storeResetExport: m.storeResetExport,
        initialState: m.initialState,
        unresolvedReason: m.unresolvedReason,
      }
    : { moduleKind: 'package', networkBoundaries: [] };
  return binding;
}

interface HookImportInfo {
  source: string;
  kind: HookBindingKind;
  /** Present for hooks resolved to a project file (relative import or tsconfig alias). */
  moduleAnalysis?: HookModuleAnalysis;
  /** Present for hooks covered by a ruckus.json testProviders entry. */
  customProvider?: TestProviderDefinition;
}

function analyzeAdvancedImports(
  sourceFile: ts.SourceFile,
  importMap: Map<string, ImportedBinding>,
  testProviders: TestProviderDefinition[]
): {
  dependencies: DependencyModel[];
  providers: string[];
  providerRequirements: ProviderRequirementModel[];
  hookSourceMap: Map<string, HookImportInfo>;
  unclassifiedHooks: string[];
  unregisteredPackageHooks: Array<{ source: string; hooks: string[] }>;
} {
  const unregisteredPackageHooks: Array<{ source: string; hooks: string[] }> = [];
  const dependencies: DependencyModel[] = [];
  const providers: string[] = [];
  const providerRequirements: ProviderRequirementModel[] = [];
  const hookSourceMap = new Map<string, HookImportInfo>();
  const unclassifiedHooks: string[] = [];

  const addProviderReq = (kind: ProviderKind, sourcePackage: string, hooksUsed: string[]) => {
    if (!providers.includes(sourcePackage)) providers.push(sourcePackage);
    const existing = providerRequirements.find(
      (p) => p.kind === kind && p.sourcePackage === sourcePackage
    );
    if (existing) {
      for (const h of hooksUsed) if (!existing.hooksUsed.includes(h)) existing.hooksUsed.push(h);
    } else {
      providerRequirements.push({ kind, sourcePackage, hooksUsed: [...hooksUsed] });
    }
  };

  const addPackageHooks = (
    source: string,
    specifiers: string[],
    providerKind: ProviderKind,
    kindOf: (hook: string) => HookBindingKind
  ) => {
    const hooks = specifiers.filter((s) => s.startsWith('use'));
    addProviderReq(providerKind, source, hooks);
    for (const h of hooks) hookSourceMap.set(h, { source, kind: kindOf(h) });
    dependencies.push({ source, specifiers, supportedInBasic: false });
  };

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.importClause?.isTypeOnly) continue;

    const source = stmt.moduleSpecifier.text;
    const specifiers = runtimeSpecifiers(stmt);
    if (stmt.importClause && specifiers.length === 0) continue;

    if (source === 'react') {
      if (specifiers.includes('useContext')) {
        addProviderReq('context', 'react', ['useContext']);
        hookSourceMap.set('useContext', { source: 'react', kind: 'context' });
      }
      continue;
    }

    // Declared providers win over built-in handling: the developer said how to provide them.
    const customProvider = matchTestProvider(source, sourceFile.fileName, testProviders);
    if (customProvider) {
      const covered = specifiers.filter((spec) => {
        const importedName = importMap.get(spec)?.importedName ?? spec;
        if (!/^use[A-Z0-9]/.test(importedName)) return false;
        return !customProvider.hooks || customProvider.hooks.includes(importedName);
      });
      dependencies.push({
        source,
        specifiers,
        supportedInBasic: false,
        local: Boolean(resolveLocalModule(source, sourceFile.fileName)) || undefined,
      });
      if (!providers.includes(source)) providers.push(source);
      providerRequirements.push({
        kind: 'custom',
        sourcePackage: source,
        hooksUsed: covered,
        customProvider,
      });
      for (const hook of covered) hookSourceMap.set(hook, { source, kind: 'custom', customProvider });
      continue;
    }

    if (source === FORM_PACKAGE) {
      // useForm() owns its form; context hooks need a <FormProvider> above the component
      // unless the component creates the form itself (and passes `control`).
      const imported = specifiers.map((s) => importMap.get(s)?.importedName ?? s);
      const contextHooks = imported.filter((h) => FORM_CONTEXT_HOOKS.has(h));
      const needsProvider =
        imported.includes('useFormContext') || (contextHooks.length > 0 && !imported.includes('useForm'));
      if (needsProvider) addProviderReq('form', source, contextHooks);
      dependencies.push({ source, specifiers, supportedInBasic: false });
      continue;
    }

    if (isProviderFreePackage(source)) continue;

    if (ROUTER_PACKAGES.has(source)) {
      addPackageHooks(source, specifiers, 'router', () => 'router');
      continue;
    }

    if (QUERY_PACKAGES.has(source)) {
      addPackageHooks(source, specifiers, 'query-client', (h) => {
        if (h === 'useMutation' || MUTATION_HOOK_PATTERN.test(h)) return 'mutation';
        if (source === 'swr' || SERVER_STATE_PACKAGE_HOOKS.has(h) || QUERY_HOOK_PATTERN.test(h)) {
          return 'query';
        }
        // useQueryClient, useIsFetching, ...: only need the QueryClientProvider
        return 'context';
      });
      continue;
    }

    if (I18N_PACKAGES.has(source)) {
      addPackageHooks(source, specifiers, 'i18n', () => 'i18n');
      continue;
    }

    if (STORE_PACKAGES.has(source)) {
      addPackageHooks(source, specifiers, 'store', () => 'store');
      continue;
    }

    // Project-local imports: relative paths and tsconfig path aliases (e.g. "@/features/...").
    // Custom hooks are followed into their module to learn what they wrap.
    const localFile = resolveLocalModule(source, sourceFile.fileName);
    if (!localFile) {
      // A package this analyzer has no rules for: its hooks may need a provider nobody declared
      const hooks = specifiers.filter((s) => /^use[A-Z0-9]/.test(importMap.get(s)?.importedName ?? s));
      if (hooks.length > 0) unregisteredPackageHooks.push({ source, hooks });
      continue;
    }
    dependencies.push({ source, specifiers, supportedInBasic: false, local: true, resolvedFile: localFile });

    for (const spec of specifiers) {
      if (!/^use[A-Z]/.test(spec)) continue;
      const importedName = importMap.get(spec)?.importedName ?? spec;
      const moduleAnalysis = analyzeHookModule(importedName, localFile);

      let kind: HookBindingKind | undefined;
      if (MUTATION_HOOK_PATTERN.test(spec)) kind = 'mutation';
      else if (QUERY_HOOK_PATTERN.test(spec)) kind = 'query';
      else if (moduleAnalysis.kind === 'server-state') kind = moduleAnalysis.serverStateKind ?? 'query';
      else if (moduleAnalysis.kind === 'zustand-store') kind = 'store';
      else if (STORE_OR_SESSION_HOOK_PATTERN.test(spec)) kind = 'session';
      else if (moduleAnalysis.kind === 'context') kind = 'context';

      if (!kind) {
        unclassifiedHooks.push(spec);
        continue;
      }

      const providerKind: ProviderKind =
        kind === 'mutation' || kind === 'query' ? 'query-client' : kind === 'context' ? 'context' : 'store';
      addProviderReq(providerKind, source, [spec]);
      hookSourceMap.set(spec, { source, kind, moduleAnalysis });
    }
  }

  return {
    dependencies,
    providers,
    providerRequirements,
    hookSourceMap,
    unclassifiedHooks,
    unregisteredPackageHooks,
  };
}

const providerFileCache = new Map<string, string | null>();

/**
 * An entry covers an import when the specifiers are identical, or when both resolve to the
 * same project file (the entry's path is relative to its ruckus.json; aliases use the
 * tsconfig found from there).
 */
function matchTestProvider(
  source: string,
  componentFile: string,
  testProviders: TestProviderDefinition[]
): TestProviderDefinition | undefined {
  const exact = testProviders.find((p) => p.module === source);
  if (exact || testProviders.length === 0) return exact;

  const importedFile = resolveLocalModule(source, componentFile);
  if (!importedFile) return undefined;
  return testProviders.find((p) => {
    const key = `${p.configDir}\0${p.module}`;
    if (!providerFileCache.has(key)) {
      providerFileCache.set(
        key,
        resolveLocalModule(p.module, path.join(p.configDir, 'ruckus.json')) ?? null
      );
    }
    return providerFileCache.get(key) === importedFile;
  });
}

/**
 * `const loginMutation = useLoginMutation()` / `const { login, status } = useAuthSession()`
 * for every classified hook, with integration information attached.
 */
function collectHookBindings(
  root: ComponentFunction | ts.SourceFile,
  hookSourceMap: Map<string, HookImportInfo>,
  componentImportMap: Map<string, ImportedBinding>,
  componentFile: string
): HookBindingModel[] {
  const hookBindings: HookBindingModel[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
      const call = node.initializer;
      const callee = call.expression.getText();
      const info = hookSourceMap.get(callee);
      if (info) {
        const binding: HookBindingModel = { hookName: callee, source: info.source, kind: info.kind };
        if (info.customProvider) binding.customProvider = info.customProvider;

        if (info.moduleAnalysis) {
          const m = info.moduleAnalysis;
          binding.integration = {
            moduleFile: m.moduleFile,
            moduleKind: m.kind,
            networkBoundaries: m.networkBoundaries,
            storeResetExport: m.storeResetExport,
            initialState: m.initialState,
            unresolvedReason: m.unresolvedReason,
            passthrough: m.passthrough,
            transformedBy: m.transformedBy,
          };
          const imported = componentImportMap.get(callee);
          if (imported && imported.importedName !== callee) binding.importedName = imported.importedName;
        } else {
          binding.integration = { moduleKind: 'package', networkBoundaries: [] };
          // Direct useQuery({ queryFn }) / useMutation({ mutationFn }) in the component
          if (SERVER_STATE_PACKAGE_HOOKS.has(callee)) {
            const names = findRequestFunctionNames(call);
            const { boundaries, unresolved } = resolveRequestFunctions(
              names,
              componentImportMap,
              componentFile,
              callee
            );
            binding.integration.networkBoundaries = boundaries;
            const flow = analyzeResultFlow(call);
            binding.integration.passthrough = flow.passthrough;
            binding.integration.transformedBy = flow.transformedBy;
            if (boundaries.length === 0) {
              binding.integration.unresolvedReason =
                unresolved.length > 0
                  ? `request function(s) ${unresolved.join(', ')} passed to ${callee} are not imported from a mockable project module.`
                  : `no queryFn/mutationFn request call could be identified in ${callee}(...).`;
            }
          }
        }

        if (ts.isIdentifier(node.name)) {
          binding.assignedVar = node.name.text;
        } else if (ts.isObjectBindingPattern(node.name)) {
          binding.destructuredProps = [];
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            binding.destructuredProps.push(el.name.text);
            if (el.propertyName && ts.isIdentifier(el.propertyName)) {
              binding.destructuredFields = { ...binding.destructuredFields, [el.name.text]: el.propertyName.text };
            }
          }
        }
        binding.callSpan = [call.getStart(), call.end];
        // useTasksQuery({ enabled: !!profile }) / useQuery({ …, enabled: !!profile })
        const opts = call.arguments[0];
        if (opts && ts.isObjectLiteralExpression(opts)) {
          const enabled = opts.properties.find(
            (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText() === 'enabled'
          );
          if (enabled) {
            binding.enabledExpression = ts.isPropertyAssignment(enabled)
              ? enabled.initializer.getText()
              : (enabled as ts.ShorthandPropertyAssignment).name.getText();
          }
        }
        // const status = useStore((s) => s.status)
        const selector = call.arguments[0];
        if (
          selector &&
          ts.isArrowFunction(selector) &&
          selector.parameters.length === 1 &&
          ts.isIdentifier(selector.parameters[0]!.name) &&
          ts.isPropertyAccessExpression(selector.body) &&
          ts.isIdentifier(selector.body.expression) &&
          selector.body.expression.text === (selector.parameters[0]!.name as ts.Identifier).text
        ) {
          binding.selectorField = selector.body.name.text;
        }

        hookBindings.push(binding);
      }
    }
    ts.forEachChild(node, visit);
  };

  if (ts.isSourceFile(root)) visit(root);
  else if (root.body) visit(root.body);
  return hookBindings;
}
