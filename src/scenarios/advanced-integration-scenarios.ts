import type {
  ComponentModel,
  HookBindingModel,
  NetworkBoundaryModel,
} from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import type {
  ImportModel,
  MockBehaviorOverride,
  ModuleMockModel,
  SetupModel,
  SkippedScenarioModel,
  TestFileModel,
  TestScenarioModel,
  TestWrapperModel,
  UserActionModel,
  ScenarioEvidence,
} from '../model/test-model.js';
import { evidenceAt } from './evidence.js';
import { MODEL_VERSION } from '../model/component-model.js';
import * as path from 'node:path';
import type { TestProviderDefinition } from '../config/test-providers.js';
import { rebaseModuleSpecifier, resolveComponentImportPath } from '../renderer/import-path.js';
import { I18N_DEFAULT, type AdvancedScenarioPlanResult } from './advanced-scenarios.js';
import { buildRequiredPropsAndArrangement, formHostWrapper } from './intermediate-scenarios.js';
import { browserApiStubs } from './browser-stubs.js';
import { buildSubmitActions, providerBoundRefusals } from './shared.js';
import { dropCoveredSkips, integrationHookEnv, isVisible, pickVisibleHeading, withRenderEnv } from './visibility.js';
import {
  addDependentRequestScenarios,
  addMutationDataScenario,
  addNavigationScenarios,
  addQueryDataScenarios,
  type IntegrationDataContext,
  type ScenarioFactory,
} from './integration-data-scenarios.js';

/**
 * Advanced `--type integration` strategy (component-level integration):
 *
 * - Real providers: TanStack QueryClient, router (MemoryRouter or a TanStack test router),
 *   and real Zustand stores (reset to their initial state before each test).
 * - Providers declared in ruckus.json `testProviders` are mounted from their declared
 *   setup/wrap/reset, innermost (closest to the component), in declaration order.
 * - The ONLY mocked boundary is the request function each query/mutation calls
 *   (e.g. `loginWithCredentials` in `auth.api.ts`), mocked with `importOriginal` so the
 *   rest of that module stays real.
 * - If a provider or the network boundary cannot be determined, generation is rejected
 *   instead of silently falling back to unit-style hook mocks.
 */

const REACT_ROUTER_PACKAGES = new Set(['react-router', 'react-router-dom']);
const TANSTACK_ROUTER_PACKAGE = '@tanstack/react-router';
const TANSTACK_QUERY_PACKAGE = '@tanstack/react-query';

interface BoundaryUse {
  ref: NetworkBoundaryModel;
  trigger: 'mount' | 'submit';
}

export function planAdvancedIntegrationScenarios(
  component: ComponentModel,
  componentImportPath: string,
  testFilePath: string
): AdvancedScenarioPlanResult {
  const diagnostics: Diagnostic[] = [...component.diagnostics];
  if (diagnostics.some((d) => d.severity === 'error')) {
    return { testFileModel: null, diagnostics };
  }

  const reject = (code: string, message: string): void => {
    diagnostics.push({ severity: 'error', code, message });
  };
  const warn = (code: string, message: string): void => {
    diagnostics.push({ severity: 'warning', code, message });
  };

  const imports: ImportModel[] = [
    component.exportKind === 'default'
      ? { from: componentImportPath, defaultImport: component.name }
      : { from: componentImportPath, named: [component.name] },
  ];
  const wrappers: TestWrapperModel[] = [];
  const setup: SetupModel[] = [...browserApiStubs(component, 'project')];
  const skipped: SkippedScenarioModel[] = [];
  const boundaryUses: BoundaryUse[] = [];
  const packageMocks: ModuleMockModel[] = [];
  const bindings = component.hookBindings ?? [];
  // Child components render inside the same providers. A child reading React Context
  // directly usually gets it from a parent in the same tree, so only its hooks are checked.
  const providerReqs = [
    ...(component.providerRequirements ?? []),
    ...(component.descendantProviderRequirements ?? []).filter((p) => p.kind !== 'context'),
  ];

  // 1. Providers -------------------------------------------------------------
  const queryReq = providerReqs.filter((p) => p.kind === 'query-client');
  if (queryReq.length > 0) {
    const unsupportedQueryLib = queryReq.find(
      (p) => p.sourcePackage === 'react-query' || p.sourcePackage === 'swr'
    );
    if (unsupportedQueryLib) {
      reject(
        'INTEGRATION_UNSUPPORTED_QUERY_LIBRARY',
        `"${unsupportedQueryLib.sourcePackage}" is not supported for integration tests (only @tanstack/react-query). Use --type unit.`
      );
    } else {
      wrappers.push({ kind: 'query-client' });
      imports.push({ from: TANSTACK_QUERY_PACKAGE, named: ['QueryClient', 'QueryClientProvider'] });
    }
  }

  const routerReq = providerReqs.find((p) => p.kind === 'router');
  if (routerReq) {
    if (REACT_ROUTER_PACKAGES.has(routerReq.sourcePackage)) {
      wrappers.push({ kind: 'memory-router', initialEntries: ['/'] });
      imports.push({ from: routerReq.sourcePackage, named: ['MemoryRouter'] });
    } else if (routerReq.sourcePackage === TANSTACK_ROUTER_PACKAGE) {
      wrappers.push({ kind: 'tanstack-router', initialEntries: ['/'] });
      imports.push({
        from: TANSTACK_ROUTER_PACKAGE,
        named: [
          'RouterProvider',
          'createMemoryHistory',
          'createRootRoute',
          'createRoute',
          'createRouter',
        ],
      });
    } else {
      reject(
        'INTEGRATION_UNSUPPORTED_ROUTER',
        `Router package "${routerReq.sourcePackage}" has no supported test provider. Use --type unit.`
      );
    }
  }

  const formHost = formHostWrapper(component.props);
  if (formHost || providerReqs.some((p) => p.kind === 'form')) {
    wrappers.push(formHost ?? { kind: 'form-provider' });
    imports.push({ from: 'react-hook-form', named: ['FormProvider', 'useForm'] });
  }

  // Declared providers (ruckus.json testProviders) ------------------------------
  const declared: TestProviderDefinition[] = [];
  for (const req of providerReqs) {
    if (req.kind === 'custom' && req.customProvider && !declared.includes(req.customProvider)) {
      declared.push(req.customProvider);
    }
  }
  for (const provider of declared) {
    for (const imp of provider.imports) {
      imports.push({
        from: importFromConfig(imp.from, provider.configDir, testFilePath),
        named: imp.named,
        defaultImport: imp.default,
      });
    }
    if (provider.wrap || provider.setup.length > 0) {
      wrappers.push({ kind: 'custom', name: provider.name, setup: provider.setup, wrap: provider.wrap });
    }
    for (const statement of provider.reset) setup.push({ statement });
  }
  const unprovided = providerBoundRefusals(component, 'integration', declared.map((p) => p.wrap ?? ''));
  if (unprovided.length > 0) return { testFileModel: null, diagnostics: [...diagnostics, ...unprovided] };

  // 2. Hook dependencies -----------------------------------------------------
  for (const binding of bindings) {
    const integ = binding.integration;
    switch (binding.kind) {
      case 'custom':
        // Rendered for real inside its declared provider (see above).
        break;

      case 'router':
        // navigate(...) calls are planned with the other data scenarios below
        break;

      case 'query':
      case 'mutation': {
        if (!integ || integ.networkBoundaries.length === 0) {
          reject(
            'INTEGRATION_NETWORK_BOUNDARY_UNRESOLVED',
            `Cannot find the network boundary of "${binding.hookName}": ${
              integ?.unresolvedReason ?? 'hook could not be analyzed.'
            } Use --type unit, or call an exported API function from queryFn/mutationFn.`
          );
          break;
        }
        for (const ref of integ.networkBoundaries) {
          boundaryUses.push({ ref, trigger: ref.trigger ?? (binding.kind === 'mutation' ? 'submit' : 'mount') });
        }
        break;
      }

      case 'store':
      case 'session': {
        if (integ?.moduleKind === 'zustand-store') {
          if (integ.storeResetExport && integ.moduleFile) {
            const storeExport = integ.storeResetExport;
            imports.push({
              from: resolveComponentImportPath(testFilePath, integ.moduleFile),
              named: [storeExport],
            });
            setup.push({
              statement: `${storeExport}.setState(${storeExport}.getInitialState(), true);`,
            });
          } else {
            warn(
              'INTEGRATION_STORE_NOT_RESET',
              `Zustand store behind "${binding.hookName}" has no exported store instance to reset; state may leak between tests.`
            );
          }
        } else if (integ?.moduleKind === 'package') {
          warn(
            'INTEGRATION_STORE_NOT_RESET',
            `"${binding.hookName}" from "${binding.source}" is used directly; store state is not reset between tests.`
          );
        } else {
          reject(
            'INTEGRATION_PROVIDER_UNKNOWN',
            `Cannot determine how to provide "${binding.hookName}" for a real render: ${
              integ?.unresolvedReason ?? 'unsupported store/session pattern.'
            } Use --type unit.`
          );
        }
        break;
      }

      case 'context': {
        // Context hooks from TanStack Query (useQueryClient) are satisfied by QueryClientProvider.
        if (binding.source === TANSTACK_QUERY_PACKAGE) break;
        reject(
          'INTEGRATION_PROVIDER_UNKNOWN',
          `"${binding.hookName}" needs a React Context provider that could not be determined. Use --type unit.`
        );
        break;
      }

      case 'i18n': {
        // Translation is not the subject of the test: return keys, keep the rest of the module.
        if (!packageMocks.some((m) => m.modulePath === binding.source)) {
          packageMocks.push({
            modulePath: binding.source,
            partial: true,
            reason: 'i18n is outside the integration boundary: translations return their keys.',
            namedExports: [
              {
                name: binding.hookName,
                kind: 'hook',
                defaultReturnExpression: I18N_DEFAULT,
              },
            ],
          });
        }
        break;
      }
    }
  }

  // Hooks of rendered child components run for real too: their requests are mocked at the
  // same boundary (and stay pending), their stores are reset, i18n returns keys.
  const childNotes = new Set<string>();
  for (const child of component.descendantHooks ?? []) {
    if (child.kind === 'page') continue; // children's own hooks run for real in integration
    const integ = child.integration;
    const childName = child.fromFile.split(/[\\/]/).pop();
    if (child.kind === 'query' || child.kind === 'mutation') {
      if (!integ || integ.networkBoundaries.length === 0) {
        childNotes.add(
          `"${child.hookName}" in ${childName} runs unmocked: ${integ?.unresolvedReason ?? 'its request function was not found.'} It may send a real request.`
        );
        continue;
      }
      for (const ref of integ.networkBoundaries) {
        boundaryUses.push({ ref, trigger: ref.trigger ?? (child.kind === 'mutation' ? 'submit' : 'mount') });
      }
    } else if ((child.kind === 'store' || child.kind === 'session') && integ?.moduleKind === 'zustand-store') {
      if (integ.storeResetExport && integ.moduleFile) {
        const statement = `${integ.storeResetExport}.setState(${integ.storeResetExport}.getInitialState(), true);`;
        if (!setup.some((s) => s.statement === statement)) {
          imports.push({ from: resolveComponentImportPath(testFilePath, integ.moduleFile), named: [integ.storeResetExport] });
          setup.push({ statement });
        }
      }
    } else if (child.kind === 'context' && child.source !== TANSTACK_QUERY_PACKAGE && child.source !== 'react') {
      childNotes.add(
        `"${child.hookName}" in ${childName} reads a React Context; if its provider is not rendered inside ${component.name}, the render fails. Declare it in ruckus.json "testProviders".`
      );
    } else if (child.kind === 'i18n' && !packageMocks.some((m) => m.modulePath === child.source)) {
      packageMocks.push({
        modulePath: child.source,
        partial: true,
        reason: 'i18n is outside the integration boundary: translations return their keys.',
        namedExports: [{ name: child.exportName, kind: 'hook', defaultReturnExpression: I18N_DEFAULT }],
      });
    }
  }
  for (const note of childNotes) warn('INTEGRATION_CHILD_DEPENDENCY', note);

  if (diagnostics.some((d) => d.severity === 'error')) {
    return { testFileModel: null, diagnostics };
  }

  // 3. Network-boundary mocks ------------------------------------------------
  const moduleMocks: ModuleMockModel[] = [...packageMocks];
  const byModule = new Map<string, BoundaryUse[]>();
  for (const use of boundaryUses) {
    const list = byModule.get(use.ref.moduleFile) ?? [];
    if (!list.some((u) => u.ref.exportName === use.ref.exportName)) list.push(use);
    byModule.set(use.ref.moduleFile, list);
  }
  for (const [moduleFile, uses] of byModule.entries()) {
    const modulePath = resolveComponentImportPath(testFilePath, moduleFile);
    // `authProvider.forgotPassword`: the object stays real, only its request methods are mocked
    const namedExports: ModuleMockModel['namedExports'] = [];
    for (const use of uses) {
      const { objectExport, member, exportName } = use.ref;
      if (!objectExport || !member) {
        namedExports.push({ name: exportName, kind: 'async-fn' });
        continue;
      }
      const object = namedExports.find((e) => e.name === objectExport);
      if (object) object.methods = [...(object.methods ?? []), member];
      else namedExports.push({ name: objectExport, kind: 'async-fn', methods: [member] });
    }
    moduleMocks.push({
      modulePath,
      partial: true,
      reason: `Network boundary: ${uses.map((u) => u.ref.evidence).join('; ')}`,
      namedExports,
    });
    imports.push({ from: modulePath, named: namedExports.map((e) => e.name) });
    for (const use of uses) {
      setup.unshift({ statement: `vi.mocked(${use.ref.exportName}).mockReset();` });
    }
  }

  // Mount-time requests stay pending unless a scenario says otherwise, so unrelated
  // scenarios never depend on an un-faked response shape.
  const mountRequests = dedupeRefs(boundaryUses.filter((u) => u.trigger === 'mount'));
  const pendingMountRequests = (except: string[] = []): MockBehaviorOverride[] =>
    mountRequests
      .filter((ref) => !except.includes(ref.exportName))
      .map((ref) => ({ exportName: ref.exportName, behavior: 'pending' as const }));

  // 4. Scenarios ---------------------------------------------------------------
  const scenarios: TestScenarioModel[] = [];
  const base = buildRequiredPropsAndArrangement(component.props);
  const scenario = (
    title: string,
    overrides: MockBehaviorOverride[],
    actions: UserActionModel[],
    assertions: TestScenarioModel['assertions'],
    evidence: ScenarioEvidence[]
  ): TestScenarioModel => ({
    title,
    evidence,
    props: base.props,
    arrangement: base.arrangement,
    mockOverrides: overrides,
    actions,
    assertions,
  });

  // On screen with real providers: requests pending, mutations idle, stores at their
  // initial state. `if (isLoading) return …` guards hide what follows them.
  const view = withRenderEnv(component, integrationHookEnv(bindings));
  const heading = pickVisibleHeading(view, base.props);
  if (heading.text) {
    scenarios.push(
      scenario(`renders ${heading.text} heading with real providers`, pendingMountRequests(), [], [
        { kind: 'async-visible-heading', target: heading.text },
      ], [
        evidenceAt(view, 'heading', view.elements.find((el) => el.role === 'heading' && el.textContent === heading.text)),
      ])
    );
  } else if (heading.hiddenBy) {
    skipped.push({
      title: `renders ${heading.hiddenBy.text} heading`,
      reason: `only rendered when ${heading.hiddenBy.condition}; with requests pending it is not on screen, and the loaded state needs a data fixture.`,
    });
  }

  const ctx: IntegrationDataContext = { view, props: base.props, scenarios, skipped, scenario, pendingMountRequests };
  for (const binding of bindings) {
    const all = binding.integration?.networkBoundaries ?? [];
    // a hook that loads with useQuery and submits with useMutation: each scenario uses its own request
    const refs = all.filter((r) => (r.trigger ?? (binding.kind === 'mutation' ? 'submit' : 'mount')) === (binding.kind === 'mutation' ? 'submit' : 'mount'));
    if (refs.length === 0) continue;
    if (binding.kind === 'mutation') {
      addMutationScenarios(ctx, binding, refs);
    } else if (binding.kind === 'query') {
      addQueryScenarios(ctx, binding, refs);
    }
  }
  const routerWrapper = wrappers.find((w) => w.kind === 'tanstack-router' || w.kind === 'memory-router');
  addNavigationScenarios(ctx, bindings, routerWrapper, routerReq?.sourcePackage, imports);
  addDependentRequestScenarios(ctx, bindings);

  if (scenarios.length === 0) {
    diagnostics.push({
      severity: 'error',
      code: 'INTEGRATION_NO_OBSERVABLE_BEHAVIOR',
      message:
        'No observable behavior (static heading, loading/error UI, form submission) was detected for an integration test.',
    });
    return { testFileModel: null, diagnostics };
  }

  return {
    testFileModel: {
      modelVersion: MODEL_VERSION,
      componentName: component.name,
      componentImportPath,
      testType: 'integration',
      imports,
      setup,
      scenarios,
      diagnostics,
      moduleMocks,
      wrappers: wrappers.length > 0 ? wrappers : undefined,
      asyncRender: true,
      skipped: dropCoveredSkips(skipped, scenarios),
    },
    diagnostics,
  };
}

/** Config paths are relative to ruckus.json; packages and tsconfig aliases are kept as written. */
function importFromConfig(from: string, configDir: string, testFilePath: string): string {
  return rebaseModuleSpecifier(from, path.join(configDir, 'ruckus.json'), testFilePath);
}

function addMutationScenarios(ctx: IntegrationDataContext, binding: HookBindingModel, refs: NetworkBoundaryModel[]): void {
  const { view: component, scenarios, skipped, scenario, pendingMountRequests } = ctx;
  const request = refs[0]!.exportName;
  const actions = buildSubmitActions(component.elements, (el) =>
    isVisible(el.visibleWhen, component, component.props.length > 0 ? buildRequiredPropsAndArrangement(component.props).props : [])
  );
  if (!actions) {
    skipped.push({
      title: `${binding.hookName} submission`,
      reason: 'no labelled inputs with a submit button were detected to trigger the mutation.',
    });
    return;
  }

  const others = pendingMountRequests([request]);

  scenarios.push(
    scenario(
      `calls ${request} when the form is submitted`,
      [...others, { exportName: request, behavior: 'pending' }],
      actions,
      [{ kind: 'async-called-times', target: request, count: 1 }],
      [evidenceAt(component, 'mutation-hook', binding), evidenceAt(component, 'form-submit', component.interactions.find((i) => i.event === 'onSubmit'))]
    )
  );

  if (binding.loadingText) {
    scenarios.push(
      scenario(
        `shows "${binding.loadingText}" while ${request} is pending`,
        [...others, { exportName: request, behavior: 'pending' }],
        actions,
        [{ kind: 'async-visible-text', target: binding.loadingText }],
        [evidenceAt(component, 'mutation-hook-loading', binding)]
      )
    );
  }

  if (binding.errorText) {
    scenarios.push(
      scenario(
        `shows an error message when ${request} fails`,
        [...others, { exportName: request, behavior: 'reject' }],
        actions,
        [{ kind: 'async-visible-text', target: binding.errorText }],
        [evidenceAt(component, 'mutation-hook-error', binding)]
      )
    );
  }

  addMutationDataScenario(ctx, binding, actions);
}

function addQueryScenarios(ctx: IntegrationDataContext, binding: HookBindingModel, refs: NetworkBoundaryModel[]): void {
  const { scenarios, scenario, pendingMountRequests } = ctx;
  const success = addQueryDataScenarios(ctx, binding);
  const names = refs.map((r) => r.exportName);
  const request = names[0]!;
  const others = pendingMountRequests(names);

  if (binding.loadingText) {
    scenarios.push(
      scenario(
        `shows "${binding.loadingText}" while ${request} is pending`,
        [...others, ...names.map((n) => ({ exportName: n, behavior: 'pending' as const }))],
        [],
        [{ kind: 'async-visible-text', target: binding.loadingText }],
        [evidenceAt(ctx.view, 'query-hook-loading', binding)]
      )
    );
  }

  if (binding.errorText) {
    scenarios.push(
      scenario(
        `shows an error message when ${request} fails`,
        [...others, ...names.map((n) => ({ exportName: n, behavior: 'reject' as const }))],
        [],
        [{ kind: 'async-visible-text', target: binding.errorText }],
        [evidenceAt(ctx.view, 'query-hook-error', binding)]
      )
    );

    if (binding.retryText) {
      // Fails once, then resolves: with a fixture the data must appear after the retry
      scenarios.push(
        scenario(
          success
            ? `shows the data after "${binding.retryText}" is clicked when ${request} failed`
            : `requests ${request} again when "${binding.retryText}" is clicked`,
          [
            ...others,
            success ? success.resolve : { exportName: request, behavior: 'pending' },
            { exportName: request, behavior: 'reject-once' },
          ],
          [
            { kind: 'wait-text', targetQuery: binding.errorText },
            { kind: 'click', targetQuery: binding.retryText, queryBy: 'role' },
          ],
          [
            { kind: 'async-called-times', target: request, count: 2 },
            ...(success ? [success.assertion] : []),
          ],
          [
            evidenceAt(ctx.view, 'query-hook-error', binding),
            evidenceAt(ctx.view, 'retry-button', ctx.view.elements.find((el) => el.role === 'button' && el.textContent === binding.retryText)),
            ...(success ? [success.evidence] : []),
          ]
        )
      );
    }
  }
}

function dedupeRefs(uses: BoundaryUse[]): NetworkBoundaryModel[] {
  const seen = new Set<string>();
  const out: NetworkBoundaryModel[] = [];
  for (const use of uses) {
    const key = `${use.ref.moduleFile}#${use.ref.exportName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(use.ref);
  }
  return out;
}
