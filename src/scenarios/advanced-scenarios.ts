import type { ComponentModel, HookBindingModel } from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import type {
  ImportModel,
  ModuleMockModel,
  SetupModel,
  TestFileModel,
  SkippedScenarioModel,
  TestScenarioModel,
  TestWrapperModel,
} from '../model/test-model.js';
import {
  addAsyncFlowScenarios,
  addIntermediateCoreScenarios,
  buildRequiredPropsAndArrangement,
} from './intermediate-scenarios.js';
import { buildSubmitActions } from './shared.js';
import { rebaseModuleSpecifier, resolveComponentImportPath } from '../renderer/import-path.js';
import { unitDefaultFor } from '../config/test-providers.js';
import { dropCoveredSkips, isVisible, pickVisibleHeading, unitHookEnv, withRenderEnv } from './visibility.js';
import { addUnitDataScenarios } from './unit-data-scenarios.js';
import { fixtureCode } from '../analyzer/core/fixture-value.js';

export interface AdvancedScenarioPlanResult {
  testFileModel: TestFileModel | null;
  diagnostics: Diagnostic[];
}

type MockExport = ModuleMockModel['namedExports'][number];

/**
 * Advanced `--type unit` strategy: everything Intermediate generates, plus connected-component
 * scenarios. Router, query, mutation, store and session hooks are mocked with controlled
 * return values; plain service functions used by async handlers are mocked as in
 * Intermediate. Integration planning lives in advanced-integration-scenarios.ts.
 */
export function planAdvancedScenarios(
  component: ComponentModel,
  componentImportPath: string,
  testFilePath?: string
): AdvancedScenarioPlanResult {
  if (component.diagnostics.some((d) => d.severity === 'error')) {
    return { testFileModel: null, diagnostics: component.diagnostics };
  }

  const hookBindings = component.hookBindings ?? [];
  const hookNames = new Set(hookBindings.map((b) => b.hookName));

  // 1. Mocks -----------------------------------------------------------------
  const mocksByModule = new Map<string, MockExport[]>();
  const addMock = (modulePath: string, exp: MockExport): void => {
    const list = mocksByModule.get(modulePath) ?? [];
    if (!list.some((e) => e.name === exp.name)) list.push(exp);
    mocksByModule.set(modulePath, list);
  };

  // Hooks of declared providers (ruckus.json testProviders) are mocked with the declared
  // default, including hooks called without assigning the result.
  const diagnostics: Diagnostic[] = [...component.diagnostics];
  for (const req of component.providerRequirements ?? []) {
    if (req.kind !== 'custom' || !req.customProvider) continue;
    for (const hook of req.hooksUsed) {
      const declared = unitDefaultFor(req.customProvider, hook);
      if (!declared) {
        diagnostics.push({
          code: 'TEST_PROVIDER_NO_UNIT_DEFAULT',
          severity: 'warning',
          message: `"${hook}" (provider "${req.customProvider.name}") is mocked to return {}; set "unitDefault" in ruckus.json testProviders to return a realistic value.`,
        });
      }
      addMock(req.sourcePackage, { name: hook, kind: 'hook', defaultReturnExpression: declared ?? '{}' });
    }
  }

  for (const binding of hookBindings) {
    if (binding.source === 'react' || binding.kind === 'custom') continue;
    addMock(binding.source, {
      name: binding.hookName,
      kind: 'hook',
      defaultReturnExpression: buildDefaultHookReturn(binding),
    });
  }

  // Hooks of rendered child components run inside this test too: mock them with the same
  // defaults (never overridden, so they are neither imported nor re-applied per test).
  // A module the component already mocks is extended rather than mocked twice.
  const fileToKey = new Map<string, string>();
  for (const dep of component.dependencies) if (dep.resolvedFile) fileToKey.set(dep.resolvedFile, dep.source);
  for (const b of hookBindings) {
    if (b.integration?.moduleFile && !fileToKey.has(b.integration.moduleFile)) {
      fileToKey.set(b.integration.moduleFile, b.source);
    }
  }
  const absoluteKeys = new Map<string, string>(); // key → project file, for child-only modules
  const childImports = new Map<string, Set<string>>();
  const childOnly = new Set<string>(); // `${key}\0${name}`
  for (const child of component.descendantHooks ?? []) {
    if (child.source === 'react') continue;
    if (child.kind === 'custom' && !child.customProvider) continue;
    let key = child.source;
    if (child.moduleFile) {
      key = fileToKey.get(child.moduleFile) ?? `\0${child.moduleFile}`;
      if (key.startsWith('\0')) absoluteKeys.set(key, child.moduleFile);
    }
    const names = childImports.get(key) ?? new Set<string>();
    child.siblingSpecifiers.forEach((s) => names.add(s));
    childImports.set(key, names);

    const existing = mocksByModule.get(key)?.some((e) => e.name === child.exportName);
    if (existing) continue;
    childOnly.add(`${key}\0${child.exportName}`);
    addMock(key, {
      name: child.exportName,
      kind: 'hook',
      defaultReturnExpression:
        child.kind === 'custom'
          ? (unitDefaultFor(child.customProvider!, child.exportName) ?? '{}')
          : buildDefaultHookReturn(child),
    });
  }

  // Service functions awaited by handlers/effects (not hooks): Intermediate-style async flows
  const serviceFlows = component.asyncFlows.filter(
    (f) =>
      f.sourceDependency &&
      !hookNames.has(f.sourceDependency) &&
      !/^use[A-Z]/.test(f.sourceDependency)
  );
  const mockedServiceFlows = serviceFlows.filter((flow) => {
    const dep = component.dependencies.find(
      (d) => d.local && d.specifiers.includes(flow.sourceDependency!)
    );
    if (!dep) return false;
    addMock(dep.source, { name: flow.sourceDependency!, kind: 'async-fn' });
    return true;
  });

  const moduleMocks: ModuleMockModel[] = [];
  const imports: ImportModel[] = [
    component.exportKind === 'default'
      ? { from: componentImportPath, defaultImport: component.name }
      : { from: componentImportPath, named: [component.name] },
  ];
  const setup: SetupModel[] = [];

  const testImported = new Set<string>(); // `${modulePath}\0${name}` the test imports
  for (const [modulePath, namedExports] of mocksByModule.entries()) {
    const importedFromModule = [
      ...(component.dependencies.find((d) => d.source === modulePath)?.specifiers ?? []),
      ...(childImports.get(modulePath) ?? []),
    ];
    // Keep the real module when the component or a child also uses exports that are not mocked
    const keepsOtherExports = importedFromModule.some(
      (s) => !namedExports.some((e) => e.name === s)
    );
    // vi.mock resolves relative to the test file, which may live elsewhere (--output)
    const absolute = absoluteKeys.get(modulePath);
    let fromTest: string;
    if (absolute) {
      if (!testFilePath) continue;
      fromTest = resolveComponentImportPath(testFilePath, absolute);
    } else {
      fromTest = testFilePath
        ? rebaseModuleSpecifier(modulePath, component.sourcePath, testFilePath)
        : modulePath;
    }
    moduleMocks.push({ modulePath: fromTest, namedExports, partial: keepsOtherExports || undefined });
    const named = namedExports
      .filter((e) => !childOnly.has(`${modulePath}\0${e.name}`))
      .map((e) => e.name);
    named.forEach((n) => testImported.add(`${fromTest}\0${n}`));
    if (named.length > 0) imports.push({ from: fromTest, named });
  }

  if (moduleMocks.length > 0) {
    setup.push({ statement: 'vi.clearAllMocks();' });
    // Per-test overrides must not leak: restore every mock to its default before each test
    for (const mock of moduleMocks) {
      for (const exp of mock.namedExports) {
        if (!testImported.has(`${mock.modulePath}\0${exp.name}`)) continue;
        setup.push({
          statement: exp.defaultReturnExpression
            ? `vi.mocked(${exp.name}).mockReturnValue((${exp.defaultReturnExpression}) as any);`
            : `vi.mocked(${exp.name}).mockReset();`,
        });
      }
    }
  }

  // Form context (react-hook-form) is local UI state, not an external dependency: the
  // component is rendered inside a real <FormProvider> instead of mocking the hooks.
  const wrappers: TestWrapperModel[] = [];
  if (
    [...(component.providerRequirements ?? []), ...(component.descendantProviderRequirements ?? [])].some(
      (p) => p.kind === 'form'
    )
  ) {
    wrappers.push({ kind: 'form-provider' });
    imports.push({ from: 'react-hook-form', named: ['FormProvider', 'useForm'] });
  }

  // 2. Scenarios ---------------------------------------------------------------
  // What is on screen follows from the mocked defaults: `if (isLoading) return …` guards
  // and `{error && …}` branches are evaluated against them.
  const view = withRenderEnv(
    component,
    unitHookEnv(hookBindings, (b) =>
      b.kind === 'custom'
        ? b.customProvider
          ? (unitDefaultFor(b.customProvider, b.hookName) ?? '{}')
          : undefined
        : buildDefaultHookReturn(b)
    )
  );
  const scenarios: TestScenarioModel[] = [];
  const skipped: SkippedScenarioModel[] = [];
  addBaselineHeadingScenario(view, scenarios, skipped);
  addIntermediateCoreScenarios(view, scenarios);
  addMutationScenarios(view, hookBindings, scenarios);
  addQueryScenarios(component, hookBindings, scenarios);
  addUnitDataScenarios(view, hookBindings, scenarios, skipped);
  if (mockedServiceFlows.length > 0) {
    addAsyncFlowScenarios({ ...component, asyncFlows: mockedServiceFlows }, moduleMocks, scenarios);
  }

  if (scenarios.length === 0) {
    const base = buildRequiredPropsAndArrangement(component.props);
    scenarios.push({
      title: `renders ${component.name} without crashing`,
      props: base.props,
      arrangement: base.arrangement,
      actions: [],
      assertions: [],
    });
  }

  return {
    testFileModel: {
      componentName: component.name,
      componentImportPath,
      testType: 'unit',
      imports,
      setup,
      scenarios,
      diagnostics,
      moduleMocks,
      wrappers: wrappers.length > 0 ? wrappers : undefined,
      skipped: dropCoveredSkips(skipped, scenarios).length > 0 ? dropCoveredSkips(skipped, scenarios) : undefined,
    },
    diagnostics,
  };
}

/** Translations return their keys; `i18n` covers language switchers. */
export const I18N_DEFAULT =
  "{ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: vi.fn() } }";
const MUTATION_DEFAULT =
  '{ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null }';
const QUERY_DEFAULT =
  '{ data: [], isLoading: false, isError: false, error: null, refetch: vi.fn() }';

function buildDefaultHookReturn(binding: HookBindingModel): string {
  switch (binding.kind) {
    case 'router':
      return 'vi.fn()';
    case 'mutation':
      return MUTATION_DEFAULT;
    case 'query':
      // A type-correct sample of the hook's data when one could be built
      return binding.dataFixture?.value !== undefined
        ? `{ data: ${fixtureCode(binding.dataFixture.value)}, isLoading: false, isError: false, error: null, refetch: vi.fn() }`
        : QUERY_DEFAULT;
    case 'i18n':
      return I18N_DEFAULT;
    case 'session':
    case 'store': {
      // Keyed by the field read (`{ data: profile }` reads `data`)
      const read = (binding.destructuredProps ?? []).map((local) => binding.destructuredFields?.[local] ?? local);
      const fields = read.map((prop) => {
        if (/^(status|state|mode)$/i.test(prop)) return `${prop}: 'idle'`;
        if (/^(mfaPending|user|data|error)$/i.test(prop)) return `${prop}: null`;
        if (/^(is|has)[A-Z]/.test(prop)) return `${prop}: false`;
        return `${prop}: vi.fn()`;
      });
      return fields.length > 0 ? `{ ${fields.join(', ')} }` : '{}';
    }
    default:
      return '{}';
  }
}

function addBaselineHeadingScenario(
  component: ComponentModel,
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const base = buildRequiredPropsAndArrangement(component.props);
  const { text, hiddenBy } = pickVisibleHeading(component, base.props);
  if (!text) {
    if (hiddenBy) {
      skipped.push({
        title: `renders ${hiddenBy.text} heading`,
        reason: `only rendered when ${hiddenBy.condition}, which the default mocks do not satisfy.`,
      });
    }
    return;
  }

  scenarios.push({
    title: `renders ${text} heading`,
    props: base.props,
    arrangement: base.arrangement,
    actions: [],
    assertions: [{ kind: 'visible-heading', target: text }],
  });
}

function addMutationScenarios(
  component: ComponentModel,
  hookBindings: HookBindingModel[],
  scenarios: TestScenarioModel[]
): void {
  const mutationHook = hookBindings.find((b) => b.kind === 'mutation');
  if (!mutationHook) return;
  const base = buildRequiredPropsAndArrangement(component.props);
  const mutationState = (fields: string): string =>
    `{ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), ${fields} } as any`;

  if (mutationHook.loadingText) {
    scenarios.push({
      title: `shows loading state while ${mutationHook.hookName} is pending`,
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [
        {
          exportName: mutationHook.hookName,
          behavior: 'return',
          valueExpression: mutationState('isPending: true, isError: false, error: null'),
        },
      ],
      actions: [],
      assertions: [{ kind: 'visible-text', target: mutationHook.loadingText }],
    });
  }

  if (mutationHook.errorText) {
    scenarios.push({
      title: `displays error message when ${mutationHook.hookName} fails`,
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [
        {
          exportName: mutationHook.hookName,
          behavior: 'return',
          valueExpression: mutationState(
            'isPending: false, isError: true, error: new Error("Request failed")'
          ),
        },
      ],
      actions: [],
      assertions: [{ kind: 'visible-text', target: mutationHook.errorText }],
    });
  }

  const actions = buildSubmitActions(component.elements, (el) =>
    isVisible(el.visibleWhen, component, base.props)
  );
  if (actions) {
    scenarios.push({
      title: `submits form and invokes ${mutationHook.hookName}`,
      props: base.props,
      arrangement: [...base.arrangement, { statement: 'const mockMutate = vi.fn();' }],
      mockOverrides: [
        {
          exportName: mutationHook.hookName,
          behavior: 'return',
          valueExpression:
            '{ mutate: mockMutate, mutateAsync: mockMutate, reset: vi.fn(), isPending: false, isError: false, error: null } as any',
        },
      ],
      actions,
      assertions: [{ kind: 'called', target: 'mockMutate' }],
    });
  }
}

function addQueryScenarios(
  component: ComponentModel,
  hookBindings: HookBindingModel[],
  scenarios: TestScenarioModel[]
): void {
  const queryHook = hookBindings.find((b) => b.kind === 'query');
  if (!queryHook) return;
  const base = buildRequiredPropsAndArrangement(component.props);

  if (queryHook.loadingText) {
    scenarios.push({
      title: `renders loading state for ${queryHook.hookName}`,
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [
        {
          exportName: queryHook.hookName,
          behavior: 'return',
          valueExpression:
            '{ data: undefined, isLoading: true, isError: false, error: null, refetch: vi.fn() } as any',
        },
      ],
      actions: [],
      assertions: [{ kind: 'visible-text', target: queryHook.loadingText }],
    });
  }

  if (queryHook.errorText) {
    scenarios.push({
      title: `renders error state for ${queryHook.hookName}`,
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [
        {
          exportName: queryHook.hookName,
          behavior: 'return',
          valueExpression:
            '{ data: undefined, isLoading: false, isError: true, error: new Error("Failed"), refetch: vi.fn() } as any',
        },
      ],
      actions: [],
      assertions: [{ kind: 'visible-text', target: queryHook.errorText }],
    });

    // Given a query error → the error UI is shown → the user selects retry → refetch is called
    if (queryHook.retryText) {
      scenarios.push({
        title: `calls refetch when "${queryHook.retryText}" is clicked after ${queryHook.hookName} fails`,
        props: base.props,
        arrangement: [...base.arrangement, { statement: 'const mockRefetch = vi.fn();' }],
        mockOverrides: [
          {
            exportName: queryHook.hookName,
            behavior: 'return',
            valueExpression:
              '{ data: undefined, isLoading: false, isError: true, error: new Error("Failed"), refetch: mockRefetch } as any',
          },
        ],
        actions: [{ kind: 'click', targetQuery: queryHook.retryText, queryBy: 'role' }],
        assertions: [{ kind: 'called', target: 'mockRefetch' }],
      });
    }
  }
}
