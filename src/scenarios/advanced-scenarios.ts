import type { ComponentModel, HookBindingModel } from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import type {
  ImportModel,
  ModuleMockModel,
  SetupModel,
  TestFileModel,
  TestScenarioModel,
  TestWrapperModel,
} from '../model/test-model.js';
import {
  addAsyncFlowScenarios,
  addIntermediateCoreScenarios,
  buildRequiredPropsAndArrangement,
} from './intermediate-scenarios.js';
import { buildSubmitActions } from './shared.js';
import { rebaseModuleSpecifier } from '../renderer/import-path.js';
import { unitDefaultFor } from '../config/test-providers.js';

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

  for (const [modulePath, namedExports] of mocksByModule.entries()) {
    const importedFromModule =
      component.dependencies.find((d) => d.source === modulePath)?.specifiers ?? [];
    // Keep the real module when the component also uses exports that are not mocked
    const keepsOtherExports = importedFromModule.some(
      (s) => !namedExports.some((e) => e.name === s)
    );
    // vi.mock resolves relative to the test file, which may live elsewhere (--output)
    const fromTest = testFilePath
      ? rebaseModuleSpecifier(modulePath, component.sourcePath, testFilePath)
      : modulePath;
    moduleMocks.push({ modulePath: fromTest, namedExports, partial: keepsOtherExports || undefined });
    imports.push({ from: fromTest, named: namedExports.map((e) => e.name) });
  }

  if (moduleMocks.length > 0) {
    setup.push({ statement: 'vi.clearAllMocks();' });
    // Per-test overrides must not leak: restore every mock to its default before each test
    for (const mock of moduleMocks) {
      for (const exp of mock.namedExports) {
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
  if ((component.providerRequirements ?? []).some((p) => p.kind === 'form')) {
    wrappers.push({ kind: 'form-provider' });
    imports.push({ from: 'react-hook-form', named: ['FormProvider', 'useForm'] });
  }

  // 2. Scenarios ---------------------------------------------------------------
  const scenarios: TestScenarioModel[] = [];
  addBaselineHeadingScenario(component, scenarios);
  addIntermediateCoreScenarios(component, scenarios);
  addMutationScenarios(component, hookBindings, scenarios);
  addQueryScenarios(component, hookBindings, scenarios);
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
      return QUERY_DEFAULT;
    case 'i18n':
      return I18N_DEFAULT;
    case 'session':
    case 'store': {
      const fields = (binding.destructuredProps ?? []).map((prop) => {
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
  scenarios: TestScenarioModel[]
): void {
  const heading = component.elements.find(
    (el) => el.role === 'heading' && el.textContent && !el.boundProp && !el.boundState
  );
  if (!heading?.textContent) return;

  const base = buildRequiredPropsAndArrangement(component.props);
  scenarios.push({
    title: `renders ${heading.textContent} heading`,
    props: base.props,
    arrangement: base.arrangement,
    actions: [],
    assertions: [{ kind: 'visible-heading', target: heading.textContent }],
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

  const actions = buildSubmitActions(component.elements);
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
