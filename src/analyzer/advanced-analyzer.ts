import * as path from 'node:path';
import ts from 'typescript';
import { unitDefaultFor, type TestProviderDefinition } from '../config/test-providers.js';
import type {
  ComponentModel,
  DependencyModel,
  DataConstraint,
  DescendantHookModel,
  ProviderBoundElementModel,
  FixtureModel,
  NavigationModel,
  HookBindingKind,
  HookBindingModel,
  ProviderKind,
  ProviderRequirementModel,
} from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import { isAssetModule, linesOf, runtimeSpecifiers, type ComponentFunction } from './core/ast-utils.js';
import { MODEL_VERSION } from '../model/component-model.js';
import { compoundPartDiagnostic, locateExportedComponent } from './core/component-locator.js';
import { collectLocalTypeShapes, extractShapedProps } from './core/props.js';
import { analyzeJsxTree, analyzeStateAndAsync } from './core/rich-analysis.js';
import {
  analyzeHookModule,
  collectImportMap,
  parseModule,
  findExportedDeclaration,
  findRequestFunctionNames,
  resolveRequestFunctions,
  type HookModuleAnalysis,
  type ImportedBinding,
} from './hook-module-analyzer.js';
import { resolveLocalModule } from './module-resolver.js';
import { analyzeNavigations } from './navigation-analysis.js';
import { analyzePageHooks, type HookResultBuilder, type PageHookImport } from './page-hooks.js';
import { TypeFixtures } from './type-fixtures.js';
import { analyzeResultFlow } from './hook-module-analyzer.js';
import { satisfiesConstraints, describeConstraints } from './core/fixture-value.js';
import type { DeclaredFixtures } from '../config/test-fixtures.js';
import { fixtureCode } from './core/fixture-value.js';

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

/**
 * Package components that throw or misbehave unless a provider component is rendered above
 * them. `except` lists the provider itself and exports that work standalone.
 */
const PROVIDER_BOUND_PACKAGES: Array<{ source: RegExp; provider: string; except: Set<string> }> = [
  { source: /^@refinedev\//, provider: 'Refine', except: new Set(['Refine', 'GitHubBanner']) },
  {
    source: /^formik$/,
    provider: 'Formik',
    except: new Set(['Formik', 'withFormik']),
  },
  { source: /^react-intl$/, provider: 'IntlProvider', except: new Set(['IntlProvider', 'RawIntlProvider']) },
];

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
      message: `Custom hook "${hook.localName}" is not a query, store or Context hook. Unit tests mock it with a value built from its return type; integration tests run it for real, so if it needs a provider, declare it in ruckus.json "testProviders".`,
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
      providerRequirements,
      hookBindings: [],
      asyncFlows: [],
      diagnostics,
    };
  }

  const compoundPart = compoundPartDiagnostic(sourceFile, component);
  if (compoundPart) diagnostics.push(compoundPart);

  const complexProps: Array<{ name: string; typeText: string }> = [];
  const props = extractShapedProps(
    component.node,
    localTypes,
    (name, typeText) => complexProps.push({ name, typeText }),
    'project'
  );
  // Complex prop types (`Role | null`, imported generics) get a sample built from the type,
  // or a plain sample when the type reduces to a string/number/boolean (`FieldPath<T>`).
  // Otherwise there is no value to pass: an optional prop is left out of the test (and a
  // scenario that needs it is skipped), a required one makes the component unsupported.
  let propTypes: TypeFixtures | undefined;
  const param = component.node.parameters[0];
  for (const { name, typeText } of complexProps) {
    const prop = props.find((p) => p.name === name);
    if (!prop || HANDLED_PROP_TYPE.test(typeText)) continue;
    const at = param ? { file: sourcePath, start: param.getStart(), end: param.end } : undefined;
    const built = at ? (propTypes ??= new TypeFixtures(sourcePath)).propSample(at, name) : undefined;
    if (built && !built.unavailable && built.value !== undefined) {
      prop.sample = fixtureCode(built.value);
      continue;
    }
    const primitive = at ? (propTypes ??= new TypeFixtures(sourcePath)).propPrimitive(at, name) : undefined;
    if (primitive) {
      prop.sample = primitive === 'string' ? JSON.stringify(`Test ${name}`) : primitive === 'number' ? '1' : 'true';
      continue;
    }
    prop.noValue = built?.unavailable ?? `no value of type ${typeText} can be built.`;
    if (!prop.required) continue;
    diagnostics.push({
      code: 'UNSUPPORTED_PROP_ADVANCED',
      severity: 'error',
      message: `Prop "${name}" is required, and no value of its type (${typeText}) can be built: ${prop.noValue} Give it a concrete type, make it optional, or test the component through a parent that passes a real value.`,
    });
  }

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
    if (binding.kind === 'mutation') asyncFlows.push({ trigger: 'submit', sourceDependency: binding.hookName, lines: binding.lines });
    if (binding.kind === 'query') asyncFlows.push({ trigger: 'mount', sourceDependency: binding.hookName, lines: binding.lines });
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
  let pageTypes: TypeFixtures | undefined;
  const types = () => (pageTypes ??= new TypeFixtures(sourcePath));
  const fromType: HookResultBuilder = (hook, call, usage) =>
    types().hookResult({ file: call.getSourceFile().fileName, start: call.getStart(), end: call.end }, hook.localName, usage);
  const packageHooks = packageHookImports([...imports.unregisteredPackageHooks, ...imports.declaredPackageHooks], importMap);
  const pageHooks = analyzePageHooks(
    component.node,
    [...imports.unclassifiedHooks, ...imports.wrappingHooks, ...packageHooks],
    fromType,
    options.fixtures
  ).filter((b) => !(isPackageHook(b, packageHooks) && b.resultFixture?.unavailable));
  // A package hook with no built-in rules: unit tests mock it when a safe value can be built
  // from its type; otherwise (and in integration) it runs for real
  for (const { source, hooks } of imports.unregisteredPackageHooks) {
    const mocked = hooks.filter((h) => pageHooks.some((b) => b.hookName === h));
    const real = hooks.filter((h) => !mocked.includes(h));
    const list = (names: string[]) => names.map((h) => `"${h}"`).join(', ');
    const declare = `If ${hooks.length > 1 ? 'they need' : 'it needs'} a provider, declare "${source}" in ruckus.json "testProviders".`;
    diagnostics.push({
      code: 'PACKAGE_HOOK_NOT_REGISTERED',
      severity: 'warning',
      message:
        `${list(hooks)} from "${source}" ${hooks.length > 1 ? 'are' : 'is'} not a known provider hook. ` +
        (mocked.length > 0 ? `Unit tests mock ${list(mocked)} with a value built from ${mocked.length > 1 ? 'their' : 'its'} return type. ` : '') +
        (real.length > 0 ? `${list(real)} ${real.length > 1 ? 'run' : 'runs'} unmocked in unit tests (no safe value could be built). ` : '') +
        `Integration tests run ${hooks.length > 1 ? 'them' : 'it'} for real. ${declare}`,
    });
  }

  const descendants = collectDescendants(
    sourceFile,
    component.node,
    importMap,
    options.testProviders ?? [],
    types,
    options.fixtures ?? {}
  );

  // A package component that needs a provider (`<Authenticated>` → `<Refine>`): a declared
  // entry whose wrap renders that provider is mounted, whichever module it is declared for
  for (const el of descendants.providerBound) {
    const entry = (options.testProviders ?? []).find((p) => p.wrap && new RegExp(`<${el.provider}\\b`).test(p.wrap));
    const mounted = [...providerRequirements, ...descendants.providerRequirements].some((r) => r.customProvider === entry);
    if (entry && !mounted) {
      providerRequirements.push({ kind: 'custom', sourcePackage: entry.module, hooksUsed: [], customProvider: entry });
      if (!providers.includes(entry.module)) providers.push(entry.module);
    }
  }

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
    providerRequirements,
    hookBindings,
    asyncFlows,
    diagnostics,
    descendantHooks: descendants.hooks,
    descendantProviderRequirements: descendants.providerRequirements,
    providerBoundElements: descendants.providerBound.length > 0 ? descendants.providerBound : undefined,
    navigations: navigations.length > 0 ? navigations : undefined,
    pageHooks: pageHooks.length > 0 ? pageHooks : undefined,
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

    const refs = (b.integration?.networkBoundaries ?? []).filter((r) => r.trigger !== 'mount');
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
  testProviders: TestProviderDefinition[],
  types: () => TypeFixtures,
  declaredFixtures: DeclaredFixtures
): { hooks: DescendantHookModel[]; providerRequirements: ProviderRequirementModel[]; providerBound: ProviderBoundElementModel[] } {
  const hooks: DescendantHookModel[] = [];
  const providerRequirements: ProviderRequirementModel[] = [];
  const providerBound: ProviderBoundElementModel[] = [];
  const visited = new Set<string>([path.resolve(targetFile.fileName)]);
  // `provided`: provider components (`Refine`) rendered by the file or a file above it
  const queue: Array<{ file: string; root: ts.Node; imports: Map<string, ImportedBinding>; depth: number; provided: Set<string> }> = [
    { file: targetFile.fileName, root: targetNode, imports: targetImports, depth: 0, provided: new Set() },
  ];

  while (queue.length > 0) {
    const { file, root, imports, depth, provided: above } = queue.shift()!;
    if (depth >= MAX_DESCENDANT_DEPTH) continue;

    const provided = new Set([...above, ...renderedProviders(root, imports)]);
    providerBound.push(...providerBoundElements(root, imports, file, provided));
    // Project hooks run for real in integration: what they call needs its providers too
    const chain = hookChainRequirements(root, imports, file, provided, testProviders);
    for (const req of chain.requirements) {
      if (!providerRequirements.some((r) => r.kind === req.kind && r.sourcePackage === req.sourcePackage)) providerRequirements.push(req);
    }
    for (const el of chain.bound) {
      if (!providerBound.some((b) => b.tag === el.tag && b.file === el.file)) providerBound.push(el);
    }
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

      // The child's own view-model hooks: mocked with a resting value when one can be built
      // safely; otherwise they run for real, as before
      const childPageHooks = analyzePageHooks(
        childSf,
        [
          ...childImports.unclassifiedHooks,
          ...childImports.wrappingHooks,
          ...packageHookImports([...childImports.unregisteredPackageHooks, ...childImports.declaredPackageHooks], childImportMap),
        ],
        (hook, call, usage) =>
          types().hookResult({ file: call.getSourceFile().fileName, start: call.getStart(), end: call.end }, hook.localName, usage),
        declaredFixtures
      );
      for (const page of childPageHooks) {
        if (page.resultFixture?.unavailable) continue;
        if (hooks.some((h) => h.fromFile === childFile && h.hookName === page.hookName && h.kind !== 'page')) {
          // A server-state wrapper returning its own object: the page reading replaces the query one
          const at = hooks.findIndex((h) => h.fromFile === childFile && h.hookName === page.hookName);
          hooks.splice(at, 1);
        }
        const info = childImports.dependencies.find((d) => d.specifiers.includes(page.hookName));
        hooks.push({
          ...page,
          fromFile: childFile,
          moduleFile: info?.resolvedFile ?? resolveLocalModule(page.source, childFile),
          siblingSpecifiers: info?.specifiers ?? [page.hookName],
          exportName: page.importedName ?? page.hookName,
        });
      }

      queue.push({ file: childFile, root: childSf, imports: childImportMap, depth: depth + 1, provided });
    }
  }
  return { hooks, providerRequirements, providerBound };
}

/** Provider components (`Refine`, `Formik`) rendered in `root`. */
function renderedProviders(root: ts.Node, imports: Map<string, ImportedBinding>): string[] {
  const providers = new Set(PROVIDER_BOUND_PACKAGES.map((r) => r.provider));
  return [...renderedComponentTags(root)]
    .map((tag) => imports.get(tag)?.importedName)
    .filter((name): name is string => Boolean(name && providers.has(name)));
}

const MAX_HOOK_CHAIN_DEPTH = 6;

/** The exported function `name` of `file`, through `export { x } from` and `export * from`. */
function findExportedFollowingReexports(
  file: string,
  name: string,
  depth = 0
): { sf: ts.SourceFile; file: string; name: string; body: ts.Node } | undefined {
  const sf = parseModule(file);
  if (!sf || depth > 4) return undefined;
  const decl = findExportedDeclaration(sf, name);
  const body = decl?.body ?? decl?.initializer;
  if (body) return { sf, file, name, body };
  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    let target: string | undefined;
    if (!stmt.exportClause) target = name; // export * from './x'
    else if (ts.isNamedExports(stmt.exportClause)) {
      const el = stmt.exportClause.elements.find((e) => e.name.text === name);
      if (el) target = el.propertyName?.text ?? el.name.text;
    }
    if (!target) continue;
    const next = resolveLocalModule(stmt.moduleSpecifier.text, file);
    const found = next ? findExportedFollowingReexports(next, target, depth + 1) : undefined;
    if (found) return found;
  }
  return undefined;
}

/**
 * `useContext(X)` and a `throw` in the same hook, where X has no default value
 * (`createContext<T | undefined>(undefined)`): it refuses to run outside X's provider. A
 * context created with a default (`createContext(initialState)`) never reaches the throw.
 */
function readsContextAndThrows(body: ts.Node, sf: ts.SourceFile, file: string): boolean {
  const contexts: ts.Expression[] = [];
  let throws = false;
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && /^(React\.)?(useContext|use)$/.test(node.expression.getText()) && node.arguments[0]) {
      contexts.push(node.arguments[0]);
    }
    if (ts.isThrowStatement(node)) throws = true;
    ts.forEachChild(node, walk);
  };
  walk(body);
  if (!throws || contexts.length === 0) return false;
  return contexts.some((ctx) => !contextHasDefault(ctx, sf, file));
}

/** Whether the context `expr` names was created with a value (`createContext(initialState)`). */
function contextHasDefault(expr: ts.Expression, sf: ts.SourceFile, file: string): boolean {
  if (!ts.isIdentifier(expr)) return false;
  const findIn = (source: ts.SourceFile, name: string): ts.CallExpression | undefined => {
    for (const stmt of source.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer && ts.isCallExpression(decl.initializer)) {
          return /(^|\.)createContext$/.test(decl.initializer.expression.getText()) ? decl.initializer : undefined;
        }
      }
    }
    return undefined;
  };
  let created = findIn(sf, expr.text);
  if (!created) {
    const imported = collectImportMap(sf).get(expr.text);
    const other = imported ? resolveLocalModule(imported.source, file) : undefined;
    const otherSf = other ? parseModule(other) : undefined;
    created = otherSf && imported ? findIn(otherSf, imported.importedName) : undefined;
  }
  const value = created?.arguments[0];
  return Boolean(value && value.kind !== ts.SyntaxKind.NullKeyword && !(ts.isIdentifier(value) && value.text === 'undefined'));
}

/**
 * The context a hook reads without a default (`useContext(BreadcrumbContext)`), and the
 * exported component that renders `<BreadcrumbContext.Provider>`: looked for in the file that
 * creates the context, the hook's file, and the files next to the context's file.
 */
function findContextProvider(
  body: ts.Node,
  sf: ts.SourceFile,
  file: string
): { name: string; file: string; provider?: { name: string; file: string; needsProps: boolean } } | undefined {
  let arg: ts.Identifier | undefined;
  const walk = (node: ts.Node): void => {
    if (arg) return;
    if (ts.isCallExpression(node) && /^(React\.)?(useContext|use)$/.test(node.expression.getText())) {
      const a = node.arguments[0];
      if (a && ts.isIdentifier(a) && !contextHasDefault(a, sf, file)) arg = a;
    }
    ts.forEachChild(node, walk);
  };
  walk(body);
  if (!arg) return undefined;

  const imported = collectImportMap(sf).get(arg.text);
  const contextFile = imported ? resolveLocalModule(imported.source, file) : file;
  const contextName = imported ? imported.importedName : arg.text;
  if (!contextFile) return { name: contextName, file };

  const dir = path.dirname(contextFile);
  let siblings: string[] = [];
  try {
    siblings = ts.sys.readDirectory(dir, ['.tsx', '.ts'], undefined, undefined, 1).filter((f) => !/\.(d|test|spec)\.tsx?$/.test(f)).slice(0, 30);
  } catch {
    siblings = [];
  }
  const candidates = [...new Set([contextFile, file, ...siblings.map((f) => path.resolve(f))])];
  for (const candidate of candidates) {
    const csf = parseModule(candidate);
    if (!csf) continue;
    // the name the context has in this file
    const locals = new Set<string>();
    if (path.resolve(candidate) === path.resolve(contextFile)) locals.add(contextName);
    for (const [local, imp] of collectImportMap(csf)) {
      if (imp.importedName === contextName && resolveLocalModule(imp.source, candidate) === contextFile) locals.add(local);
    }
    if (locals.size === 0) continue;
    for (const stmt of csf.statements) {
      const exported = ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      const decls: Array<{ name: string; node: ts.Node }> = [];
      if (ts.isFunctionDeclaration(stmt) && stmt.name) decls.push({ name: stmt.name.text, node: stmt });
      if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer) decls.push({ name: d.name.text, node: d.initializer });
        }
      }
      for (const { name, node } of decls) {
        if (!/^[A-Z]/.test(name)) continue;
        let renders = false;
        const find = (n: ts.Node): void => {
          if (renders) return;
          if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && [...locals].some((l) => n.tagName.getText() === `${l}.Provider`)) {
            renders = true;
            return;
          }
          ts.forEachChild(n, find);
        };
        find(node);
        if (renders) return { name: contextName, file: contextFile, provider: { name, file: candidate, needsProps: providerNeedsProps(node) } };
      }
    }
  }
  return { name: contextName, file: contextFile };
}

/** A provider component whose props type requires more than `children` (`value`, `client`). */
function providerNeedsProps(node: ts.Node): boolean {
  const fn = ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node : undefined;
  const param = fn?.parameters[0];
  // `React.FC<{ children: ReactNode }>`: the props are in the variable's type
  const declType = ts.isVariableDeclaration(node.parent) ? node.parent.type : undefined;
  const typeNode = param?.type ?? (declType && ts.isTypeReferenceNode(declType) ? declType.typeArguments?.[0] : undefined);
  if (!typeNode || !ts.isTypeLiteralNode(typeNode)) return false;
  return typeNode.members.some(
    (m) => ts.isPropertySignature(m) && !m.questionToken && m.name.getText() !== 'children'
  );
}

/**
 * Package hooks reached through the project hooks `root` calls (`useLoginPage()` →
 * `useGo()` → `useNavigate()`), which integration tests run for real: a router or query
 * client they need, and hooks that only work inside a provider (`useLogin` → `<Refine>`).
 */
function hookChainRequirements(
  root: ts.Node,
  imports: Map<string, ImportedBinding>,
  file: string,
  provided: Set<string>,
  testProviders: TestProviderDefinition[]
): { requirements: ProviderRequirementModel[]; bound: ProviderBoundElementModel[] } {
  const requirements: ProviderRequirementModel[] = [];
  const bound: ProviderBoundElementModel[] = [];
  const seen = new Set<string>();

  const follow = (scope: ts.Node, scopeImports: Map<string, ImportedBinding>, scopeFile: string, chain: string[]): void => {
    const walk = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^use[A-Z0-9]/.test(node.expression.text)) {
        const imported = scopeImports.get(node.expression.text);
        if (imported) visitHook(node, imported, scopeFile, chain);
      }
      ts.forEachChild(node, walk);
    };
    walk(scope);
  };

  const visitHook = (call: ts.CallExpression, imported: ImportedBinding, scopeFile: string, chain: string[]): void => {
    const { source, importedName } = imported;
    if (chain.length === 0) return visitProjectHook(call, imported, scopeFile, chain); // the component's own calls are classified already
    // a declared ruckus.json entry provides for it
    const entry = matchTestProvider(source, scopeFile, testProviders, importedName);
    if (entry && (!entry.hooks || entry.hooks.includes(importedName))) {
      if (!requirements.some((r) => r.customProvider === entry)) {
        requirements.push({ kind: 'custom', sourcePackage: entry.module, hooksUsed: [importedName], customProvider: entry });
      }
      return;
    }
    if (ROUTER_PACKAGES.has(source)) {
      if (!requirements.some((r) => r.kind === 'router')) requirements.push({ kind: 'router', sourcePackage: source, hooksUsed: [importedName] });
      return;
    }
    if (QUERY_PACKAGES.has(source)) {
      if (!requirements.some((r) => r.kind === 'query-client')) requirements.push({ kind: 'query-client', sourcePackage: source, hooksUsed: [importedName] });
      return;
    }
    const rule = PROVIDER_BOUND_PACKAGES.find((r) => r.source.test(source));
    if (rule) {
      if (!rule.except.has(importedName) && !provided.has(rule.provider) && !bound.some((b) => b.tag === importedName)) {
        bound.push({ tag: importedName, source, provider: rule.provider, file: scopeFile, lines: linesOf(call), hookChain: chain });
      }
      return;
    }
    visitProjectHook(call, imported, scopeFile, chain);
  };

  const visitProjectHook = (call: ts.CallExpression, imported: ImportedBinding, scopeFile: string, chain: string[]): void => {
    if (chain.length >= MAX_HOOK_CHAIN_DEPTH || imported.importedName === 'default') return;
    const moduleFile = resolveLocalModule(imported.source, scopeFile);
    if (!moduleFile) return;
    const found = findExportedFollowingReexports(moduleFile, imported.importedName);
    if (!found) return;
    const key = `${found.file}#${found.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    // `const ctx = useContext(ProfileContext); if (!ctx) throw …`: needs its provider above
    if (chain.length > 0 && readsContextAndThrows(found.body, found.sf, found.file)) {
      if (!bound.some((b) => b.tag === imported.importedName)) {
        const ctx = findContextProvider(found.body, found.sf, found.file);
        // the provider through the hook's own import (`@/providers` re-exports it), if it does
        const viaSource =
          ctx?.provider && findExportedFollowingReexports(moduleFile, ctx.provider.name) ? imported.source : undefined;
        bound.push({
          tag: imported.importedName,
          source: imported.source,
          provider: ctx?.provider?.name ?? 'its React Context provider',
          file: scopeFile,
          lines: linesOf(call),
          hookChain: chain,
          throwsOutsideProvider: true,
          ...(ctx ? { contextName: ctx.name, contextFile: ctx.file } : {}),
          ...(ctx?.provider
            ? {
                providerComponent: ctx.provider.name,
                providerFile: ctx.provider.file,
                ...(viaSource ? { providerImport: viaSource } : {}),
                ...(ctx.provider.needsProps ? { providerNeedsProps: true } : {}),
              }
            : {}),
        });
      }
      return;
    }
    follow(found.body, collectImportMap(found.sf), found.file, [...chain, imported.importedName]);
  };

  follow(root, imports, file, []);
  return { requirements, bound };
}

/**
 * `<Authenticated>` from @refinedev/core and the like, rendered in `root` when their provider
 * (`<Refine>`) is not rendered by this file or by a file above it in the render chain.
 */
function providerBoundElements(
  root: ts.Node,
  imports: Map<string, ImportedBinding>,
  file: string,
  provided: Set<string>
): ProviderBoundElementModel[] {
  const found: ProviderBoundElementModel[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const local = node.tagName.getText().split('.')[0]!;
      const imported = /^[A-Z]/.test(local) ? imports.get(local) : undefined;
      const rule = imported && PROVIDER_BOUND_PACKAGES.find((r) => r.source.test(imported.source));
      if (
        imported && rule &&
        !rule.except.has(imported.importedName) &&
        !provided.has(rule.provider) &&
        !found.some((f) => f.tag === local)
      ) {
        found.push({ tag: local, source: imported.source, provider: rule.provider, file, lines: linesOf(node) });
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return found;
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
  unclassifiedHooks: PageHookImport[];
  wrappingHooks: PageHookImport[];
  unregisteredPackageHooks: Array<{ source: string; hooks: string[] }>;
  /** Package hooks a ruckus.json entry covers without a `unitDefault`: unit tests build their value from the type. */
  declaredPackageHooks: Array<{ source: string; hooks: string[] }>;
} {
  const unregisteredPackageHooks: Array<{ source: string; hooks: string[] }> = [];
  const declaredPackageHooks: Array<{ source: string; hooks: string[] }> = [];
  const dependencies: DependencyModel[] = [];
  const providers: string[] = [];
  const providerRequirements: ProviderRequirementModel[] = [];
  const hookSourceMap = new Map<string, HookImportInfo>();
  const unclassifiedHooks: PageHookImport[] = [];
  const wrappingHooks: PageHookImport[] = [];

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
    let specifiers = runtimeSpecifiers(stmt);
    if (stmt.importClause && specifiers.length === 0) continue;

    if (source === 'react') {
      if (specifiers.includes('useContext')) {
        addProviderReq('context', 'react', ['useContext']);
        hookSourceMap.set('useContext', { source: 'react', kind: 'context' });
      }
      continue;
    }

    // Declared providers win over built-in handling: the developer said how to provide them.
    const entries = matchTestProviders(source, sourceFile.fileName, testProviders);
    if (entries.length > 0) {
      const nameOf = (spec: string) => importMap.get(spec)?.importedName ?? spec;
      const hookSpecs = specifiers.filter((spec) => /^use[A-Z0-9]/.test(nameOf(spec)));
      // each hook goes to the first entry that covers it (`"hooks"`, or every hook)
      const byEntry = new Map<TestProviderDefinition, string[]>();
      for (const spec of hookSpecs) {
        const entry = entries.find((e) => !e.hooks || e.hooks.includes(nameOf(spec)));
        if (entry) byEntry.set(entry, [...(byEntry.get(entry) ?? []), spec]);
      }
      const covered = [...byEntry.values()].flat();
      for (const [customProvider, hooks] of byEntry) {
        if (!providers.includes(source)) providers.push(source);
        providerRequirements.push({ kind: 'custom', sourcePackage: source, hooksUsed: hooks, customProvider });
        for (const hook of hooks) hookSourceMap.set(hook, { source, kind: 'custom', customProvider });
        // No unitDefault (the entry's `wrap` is for integration): unit tests keep building
        // each hook's value from its type, as without the entry
        const untyped = hooks.filter((spec) => !unitDefaultFor(customProvider, nameOf(spec)));
        if (untyped.length > 0) declaredPackageHooks.push({ source, hooks: untyped });
      }
      // `"hooks": ["useBreadcrumbLabel"]`: the module's other hooks (`useProfile`) are handled
      // as without the entry
      const uncovered = hookSpecs.filter((spec) => !covered.includes(spec));
      if (uncovered.length === 0 || entries.every((e) => !e.hooks)) {
        dependencies.push({
          source,
          specifiers,
          supportedInBasic: false,
          local: Boolean(resolveLocalModule(source, sourceFile.fileName)) || undefined,
        });
        if (!providers.includes(source)) providers.push(source);
        if (byEntry.size === 0) {
          providerRequirements.push({ kind: 'custom', sourcePackage: source, hooksUsed: [], customProvider: entries[0] });
        }
        continue;
      }
      specifiers = specifiers.filter((spec) => !covered.includes(spec));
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
        unclassifiedHooks.push({ localName: spec, importedName, source, moduleFile: localFile });
        continue;
      }

      // A page hook that only uses useQuery/useMutation inside: unit tests mock it as a page
      // hook; integration keeps mocking its request at the network boundary.
      if (moduleAnalysis.kind === 'server-state' && moduleAnalysis.returnsResult === false) {
        wrappingHooks.push({ localName: spec, importedName, source, moduleFile: localFile });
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
    wrappingHooks,
    unregisteredPackageHooks,
    declaredPackageHooks,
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
  testProviders: TestProviderDefinition[],
  hook?: string
): TestProviderDefinition | undefined {
  const entries = matchTestProviders(source, componentFile, testProviders);
  return hook ? entries.find((e) => !e.hooks || e.hooks.includes(hook)) : entries[0];
}

/** Every entry for the module: one module can have several, each for its own `hooks`. */
function matchTestProviders(
  source: string,
  componentFile: string,
  testProviders: TestProviderDefinition[]
): TestProviderDefinition[] {
  const exact = testProviders.filter((p) => p.module === source);
  if (exact.length > 0 || testProviders.length === 0) return exact;

  const importedFile = resolveLocalModule(source, componentFile);
  if (!importedFile) return [];
  return testProviders.filter((p) => {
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
        const binding: HookBindingModel = { hookName: callee, source: info.source, kind: info.kind, lines: linesOf(node) };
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
            const trigger = callee === 'useMutation' ? 'submit' : 'mount';
            binding.integration.networkBoundaries = boundaries.map((b) => ({ ...b, trigger }));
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

function packageHookImports(
  unregistered: Array<{ source: string; hooks: string[] }>,
  importMap: Map<string, ImportedBinding>
): PageHookImport[] {
  return unregistered.flatMap(({ source, hooks }) =>
    hooks.map((localName) => ({
      localName,
      importedName: importMap.get(localName)?.importedName ?? localName,
      source,
      moduleFile: '',
    }))
  );
}

function isPackageHook(binding: HookBindingModel, packageHooks: PageHookImport[]): boolean {
  return packageHooks.some((p) => p.localName === binding.hookName && p.source === binding.source);
}

/** Prop types the planner gives a value of its own: a real form, a component, a ref, a React node. */
const HANDLED_PROP_TYPE =
  /^(?:UseFormReturn|Control)\b|^(?:React\.)?(?:ComponentType|FC|FunctionComponent|ElementType|ComponentClass|ExoticComponent|ForwardRefExoticComponent|JSXElementConstructor|RefObject|MutableRefObject|Ref|RefCallback)\b|^(?:LucideIcon|IconType|Icon|TablerIcon|PhosphorIcon)$|^(?:React\.)?(?:ReactNode|ReactElement)$|^JSX\.Element$/;
