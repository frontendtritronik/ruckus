import type {
  ComponentModel,
  HookBindingModel,
  PropModel,
  TestType,
} from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import type {
  AssertionModel,
  GeneratedPropValue,
  ImportModel,
  ModuleMockModel,
  SetupModel,
  TestFileModel,
  TestScenarioModel,
  TestWrapperModel,
  UserActionModel,
} from '../model/test-model.js';

export interface AdvancedScenarioPlanResult {
  testFileModel: TestFileModel | null;
  diagnostics: Diagnostic[];
}

export function planAdvancedScenarios(
  component: ComponentModel,
  componentImportPath: string,
  testType: TestType = 'unit'
): AdvancedScenarioPlanResult {
  const blockingErrors = component.diagnostics.filter((d) => d.severity === 'error');
  if (blockingErrors.length > 0) {
    return { testFileModel: null, diagnostics: component.diagnostics };
  }

  const imports: ImportModel[] = [
    component.exportKind === 'default'
      ? { from: componentImportPath, defaultImport: component.name }
      : { from: componentImportPath, named: [component.name] },
  ];

  const moduleMocks: ModuleMockModel[] = [];
  const wrappers: TestWrapperModel[] = [];
  const hookBindings = component.hookBindings ?? [];
  const providerReqs = component.providerRequirements ?? [];

  // 1. Plan provider wrappers for integration mode
  if (testType === 'integration') {
    if (providerReqs.some((p) => p.kind === 'query-client')) {
      wrappers.push({ kind: 'query-client' });
      imports.push({
        from: '@tanstack/react-query',
        named: ['QueryClient', 'QueryClientProvider'],
      });
    }
    if (providerReqs.some((p) => p.sourcePackage === 'react-router-dom')) {
      wrappers.push({ kind: 'memory-router', initialEntries: ['/'] });
      imports.push({ from: 'react-router-dom', named: ['MemoryRouter'] });
    }
  }

  // 2. Plan module mocks for hooks (router, query, mutation, session/store)
  const mockedByModule = new Map<string, ModuleMockModel['namedExports']>();

  for (const binding of hookBindings) {
    if (binding.source === 'react') continue;
    const list = mockedByModule.get(binding.source) ?? [];
    if (!list.some((e) => e.name === binding.hookName)) {
      list.push({
        name: binding.hookName,
        kind: 'hook',
        defaultReturnExpression: buildDefaultHookReturn(binding),
      });
      mockedByModule.set(binding.source, list);
    }
  }

  for (const [modulePath, namedExports] of mockedByModule.entries()) {
    moduleMocks.push({ modulePath, namedExports });
    imports.push({
      from: modulePath,
      named: namedExports.map((e) => e.name),
    });
  }

  const setup: SetupModel[] =
    moduleMocks.length > 0 ? [{ statement: 'vi.clearAllMocks();' }] : [];

  const scenarios: TestScenarioModel[] = [];

  // 3. Baseline render scenario
  addBaselineRenderScenario(component, scenarios);

  // 4. Mutation & Query hook state scenarios (loading, error, form submit)
  addMutationScenarios(component, hookBindings, scenarios);
  addQueryScenarios(component, hookBindings, scenarios);

  // 5. Fallback smoke test if no scenarios were produced
  if (scenarios.length === 0) {
    const base = buildRequiredProps(component.props);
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
      testType,
      imports,
      setup,
      scenarios,
      diagnostics: component.diagnostics,
      moduleMocks,
      wrappers: wrappers.length > 0 ? wrappers : undefined,
    },
    diagnostics: component.diagnostics,
  };
}

function buildDefaultHookReturn(binding: HookBindingModel): string {
  switch (binding.kind) {
    case 'router':
      return 'vi.fn()';
    case 'mutation':
      return '{ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null }';
    case 'query':
      return '{ data: [], isLoading: false, isError: false, error: null, refetch: vi.fn() }';
    case 'i18n':
      return '{ t: (key: string) => key }';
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

function addBaselineRenderScenario(
  component: ComponentModel,
  scenarios: TestScenarioModel[]
): void {
  const heading = component.elements.find((el) => el.role === 'heading' && el.textContent);
  if (!heading?.textContent) return;

  const base = buildRequiredProps(component.props);
  scenarios.push({
    title: `renders ${heading.textContent} heading`,
    props: base.props,
    arrangement: base.arrangement,
    actions: [],
    assertions: [{ kind: 'visible-heading', target: heading.textContent }], // <-- change from 'visible-text'
  });
}

function addMutationScenarios(
  component: ComponentModel,
  hookBindings: HookBindingModel[],
  scenarios: TestScenarioModel[]
): void {
  const mutationHook = hookBindings.find((b) => b.kind === 'mutation');
  if (!mutationHook) return;

  const base = buildRequiredProps(component.props);
  const textInputs = component.elements.filter((el) => el.role === 'textbox');
  const submitButton = component.elements.find(
    (el) => el.role === 'button' && el.inputType === 'submit'
  );

  // Scenario A: Pending / Loading state
  if (mutationHook.loadingText) {
    scenarios.push({
      title: `shows loading state while ${mutationHook.hookName} is pending`,
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [
        {
          exportName: mutationHook.hookName,
          behavior: 'return',
          valueExpression:
            '{ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), isPending: true, isError: false, error: null } as any',
        },
      ],
      actions: [],
      assertions: [{ kind: 'visible-text', target: mutationHook.loadingText }],
    });
  }

  // Scenario B: Error state
  if (mutationHook.errorText) {
    scenarios.push({
      title: `displays error message when ${mutationHook.hookName} fails`,
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [
        {
          exportName: mutationHook.hookName,
          behavior: 'return',
          valueExpression:
            '{ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: true, error: new Error("Request failed") } as any',
        },
      ],
      actions: [],
      assertions: [{ kind: 'visible-text', target: mutationHook.errorText }],
    });
  }

  // Scenario C: Form submission invokes mutate
  if (textInputs.length > 0 && submitButton) {
    const actions: UserActionModel[] = [];
    for (const input of textInputs) {
      const target = input.labelText ?? input.placeholder;
      if (!target) continue;
      const sampleValue =
        input.inputType === 'email'
          ? 'user@example.com'
          : input.inputType === 'password'
            ? 'secret123'
            : '123456';

      actions.push({
        kind: 'type',
        targetQuery: target,
        queryBy: input.labelText ? 'label' : 'placeholder',
        value: sampleValue,
      });
    }

    const submitLabel = submitButton.textContent ?? 'Submit';
    actions.push({
      kind: 'click',
      targetQuery: submitLabel,
      queryBy: 'role',
    });

    const assertions: AssertionModel[] = [{ kind: 'called', target: 'mockMutate' }];

    scenarios.push({
      title: `submits form and invokes ${mutationHook.hookName}`,
      props: base.props,
      arrangement: [
        ...base.arrangement,
        { statement: 'const mockMutate = vi.fn();' },
      ],
      mockOverrides: [
        {
          exportName: mutationHook.hookName,
          behavior: 'return',
          valueExpression:
            '{ mutate: mockMutate, mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null } as any',
        },
      ],
      actions,
      assertions,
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

  const base = buildRequiredProps(component.props);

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
  }
}

function buildRequiredProps(props: PropModel[]): {
  props: GeneratedPropValue[];
  arrangement: SetupModel[];
} {
  const generated: GeneratedPropValue[] = [];
  const arrangement: SetupModel[] = [];

  for (const prop of props) {
    if (!prop.required) continue;

    if (prop.kind === 'function') {
      arrangement.push({ statement: `const ${prop.name} = vi.fn();` });
      generated.push({ name: prop.name, expression: prop.name, isMockFn: true });
    } else if (prop.kind === 'union' && prop.unionLiterals?.[0]) {
      generated.push({ name: prop.name, expression: JSON.stringify(prop.unionLiterals[0]) });
    } else if (prop.type === 'number') {
      generated.push({ name: prop.name, expression: '1' });
    } else if (prop.type === 'boolean') {
      generated.push({ name: prop.name, expression: 'true' });
    } else if (prop.kind === 'array') {
      generated.push({ name: prop.name, expression: '[]' });
    } else if (prop.kind === 'object') {
      generated.push({ name: prop.name, expression: '{}' });
    } else {
      generated.push({ name: prop.name, expression: JSON.stringify(`test-${prop.name}`) });
    }
  }

  return { props: generated, arrangement };
}