import type {
  AssertionModel,
  ImportModel,
  MockBehaviorOverride,
  ModuleMockModel,
  TestFileModel,
  TestScenarioModel,
  TestWrapperModel,
  UserActionModel,
  ScenarioEvidence,
} from '../model/test-model.js';

const FRAMEWORK_MODULES = new Set([
  'vitest',
  '@testing-library/react',
  '@testing-library/user-event',
]);

const USER_EVENT_ACTIONS = new Set<UserActionModel['kind']>(['click', 'type', 'clear', 'select']);

function singleQuote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function renderVitestFile(model: TestFileModel): string {
  const lines: string[] = [];
  const hasWrappers = Boolean(model.wrappers && model.wrappers.length > 0);

  // 1. Runner & testing library imports (deduplicated)
  lines.push(...renderHeaderImports(model));
  const formHost = model.wrappers?.find((w) => w.kind === 'form-provider');
  const hasFormProvider = Boolean(formHost);
  const formProps = Object.entries(formHost?.formProps ?? {});
  if (hasWrappers) {
    if (formProps.length > 0) lines.push(`import { cloneElement } from 'react';`);
    lines.push(
      hasFormProvider && formProps.length === 0
        ? `import type { ReactElement, ReactNode } from 'react';`
        : `import type { ReactElement } from 'react';`
    );
  }

  // 2. Component, provider & mocked module imports (merged per module)
  for (const imp of mergeImports(model.imports.filter((i) => !FRAMEWORK_MODULES.has(i.from)))) {
    lines.push(renderImportStatement(imp));
  }

  // 3. Top-level hoisted vi.mock(...) declarations (Intermediate+)
  if (model.moduleMocks.length > 0) {
    lines.push('');
    for (const mock of model.moduleMocks) {
      lines.push(...renderModuleMock(mock));
    }
  }

  lines.push('');
  lines.push(`describe(${singleQuote(model.componentName)}, () => {`);

  if (hasFormProvider && formProps.length > 0) {
    // The component takes the form as a prop: the host creates a real one and passes it in
    const passed = formProps
      .map(([prop, kind]) => `${prop}: ${kind === 'form' ? 'methods' : 'methods.control'}`)
      .join(', ');
    const names = formProps.map(([prop]) => `\`${prop}\``).join(' and ');
    lines.push(`  // useForm() must run inside a component: FormHost passes a real form as ${names}`);
    lines.push('  function FormHost({ children }: { children: ReactElement }) {');
    lines.push('    const methods = useForm();');
    lines.push(`    return <FormProvider {...methods}>{cloneElement(children as ReactElement<any>, { ${passed} })}</FormProvider>;`);
    lines.push('  }');
    lines.push('');
  } else if (hasFormProvider) {
    // useForm() must run inside a component, so the form gets a small host
    lines.push('  function FormHost({ children }: { children: ReactNode }) {');
    lines.push('    const methods = useForm();');
    lines.push('    return <FormProvider {...methods}>{children}</FormProvider>;');
    lines.push('  }');
    lines.push('');
  }

  if (model.wrappers?.some((w) => w.kind === 'memory-router' && w.observeLocation)) {
    // Every path other than the component's renders this, so tests can read where they ended up
    lines.push('  function LocationProbe() {');
    lines.push('    return <output data-testid="ruckus-location">{useLocation().pathname}</output>;');
    lines.push('  }');
    lines.push('');
  }

  if (hasWrappers) {
    lines.push(...renderProviderHelper(model.wrappers!, Boolean(model.asyncRender)));
    lines.push('');
  }

  // 4. Shared setup block
  if (model.setup.length > 0) {
    lines.push('  beforeEach(() => {');
    for (const item of model.setup) {
      lines.push(`    ${item.statement}`);
    }
    lines.push('  });');
    lines.push('');
  }

  // 5. Render each test scenario
  model.scenarios.forEach((scenario, index) => {
    lines.push(
      ...renderScenario(model.componentName, scenario, hasWrappers, Boolean(model.asyncRender))
    );
    if (index < model.scenarios.length - 1) {
      lines.push('');
    }
  });

  // 6. Detected-but-not-generated scenarios stay visible to the reader
  if (model.skipped && model.skipped.length > 0) {
    lines.push('');
    lines.push('  // Not generated (review and add manually if needed):');
    for (const skip of model.skipped) {
      lines.push(`  // - ${skip.title}: ${skip.reason}`);
    }
  }

  lines.push('});');
  lines.push('');

  return lines.join('\n');
}

export const renderVitestTestFile = renderVitestFile;

function mergeImports(imports: ImportModel[]): ImportModel[] {
  const merged = new Map<string, { defaultImport?: string; named: string[] }>();
  for (const imp of imports) {
    const entry = merged.get(imp.from) ?? { named: [] };
    if (imp.defaultImport && !entry.defaultImport) entry.defaultImport = imp.defaultImport;
    for (const name of imp.named ?? []) {
      if (!entry.named.includes(name)) entry.named.push(name);
    }
    merged.set(imp.from, entry);
  }
  return Array.from(merged.entries()).map(([from, entry]) => ({
    from,
    defaultImport: entry.defaultImport,
    named: entry.named,
  }));
}

const WAIT_FOR_ASSERTIONS = new Set<string>(['async-called-times', 'async-called-with', 'router-path']);

function renderHeaderImports(model: TestFileModel): string[] {
  const vitestImports = new Set<string>(['describe', 'it', 'expect']);
  for (const imp of model.imports) {
    if (imp.from === 'vitest' && imp.named) {
      for (const name of imp.named) vitestImports.add(name);
    }
  }

  const needsVi =
    model.moduleMocks.length > 0 ||
    model.setup.some((s) => s.statement.includes('vi.')) ||
    model.scenarios.some(
      (sc) =>
        (sc.mockOverrides && sc.mockOverrides.length > 0) ||
        sc.props.some((p) => p.isMockFn) ||
        sc.arrangement.some((a) => a.statement.includes('vi.')) ||
        sc.assertions.some((a) => a.kind === 'called' || a.kind === 'called-with' || a.kind === 'async-called-with')
    );

  if (needsVi) {
    vitestImports.add('vi');
  }
  if (model.setup.length > 0) {
    vitestImports.add('beforeEach');
  }

  const rtlImports = new Set<string>(['render', 'screen']);
  for (const imp of model.imports) {
    if (imp.from === '@testing-library/react' && imp.named) {
      for (const name of imp.named) rtlImports.add(name);
    }
  }

  const needsFireEvent = model.scenarios.some((sc) =>
    sc.actions.some((a) => a.kind === 'submit')
  );
  if (needsFireEvent) {
    rtlImports.add('fireEvent');
  }

  const needsWaitFor = model.scenarios.some((sc) =>
    sc.assertions.some((a) => WAIT_FOR_ASSERTIONS.has(a.kind))
  );
  if (needsWaitFor) {
    rtlImports.add('waitFor');
  }

  const needsUserEvent =
    model.imports.some((imp) => imp.from === '@testing-library/user-event') ||
    model.scenarios.some((sc) => sc.actions.some((a) => USER_EVENT_ACTIONS.has(a.kind)));

  const header: string[] = [
    `import { ${Array.from(vitestImports).join(', ')} } from 'vitest';`,
    `import { ${Array.from(rtlImports).join(', ')} } from '@testing-library/react';`,
  ];

  if (needsUserEvent) {
    header.push(`import userEvent from '@testing-library/user-event';`);
  }

  return header;
}

function renderImportStatement(imp: ImportModel): string {
  const parts: string[] = [];
  if (imp.defaultImport) {
    parts.push(imp.defaultImport);
  }
  if (imp.named && imp.named.length > 0) {
    parts.push(`{ ${imp.named.join(', ')} }`);
  }
  return `import ${parts.join(', ')} from ${singleQuote(imp.from)};`;
}

function renderModuleMock(mock: ModuleMockModel): string[] {
  const lines: string[] = [];
  if (mock.reason) {
    lines.push(`// ${mock.reason}`);
  }

  const mod = singleQuote(mock.modulePath);
  const keepsObject = mock.partial && mock.namedExports.some((exp) => exp.methods);
  const exportLines = mock.namedExports.map((exp) => {
    if (exp.methods && mock.partial) {
      const methods = exp.methods.map((m) => `${m}: vi.fn()`).join(', ');
      return `    ${exp.name}: { ...actual.${exp.name}, ${methods} },`;
    }
    const fnInit = exp.defaultReturnExpression
      ? `vi.fn(() => (${exp.defaultReturnExpression}))`
      : 'vi.fn()';
    return `${keepsObject ? '    ' : '  '}${exp.name}: ${fnInit},`;
  });
  if (mock.defaultExport) exportLines.push(`${keepsObject ? '    ' : '  '}default: vi.fn(),`);

  if (keepsObject) {
    // an exported object keeps its real members; only its request methods are replaced
    lines.push(`vi.mock(${mod}, async (importOriginal) => {`);
    lines.push(`  const actual = await importOriginal<typeof import(${mod})>();`);
    lines.push('  return {');
    lines.push('    ...actual,');
    lines.push(...exportLines);
    lines.push('  };');
    lines.push('});');
    return lines;
  }
  if (mock.partial) {
    lines.push(`vi.mock(${mod}, async (importOriginal) => ({`);
    lines.push(`  ...(await importOriginal<typeof import(${mod})>()),`);
  } else {
    lines.push(`vi.mock(${singleQuote(mock.modulePath)}, () => ({`);
  }
  lines.push(...exportLines);
  lines.push('}));');
  return lines;
}

function renderProviderHelper(wrappers: TestWrapperModel[], asyncRender: boolean): string[] {
  const hasQuery = wrappers.some((w) => w.kind === 'query-client');
  const memoryRouter = wrappers.find((w) => w.kind === 'memory-router');
  const tanstackRouter = wrappers.find((w) => w.kind === 'tanstack-router');
  const custom = wrappers.filter((w) => w.kind === 'custom');

  const lines: string[] = [];
  lines.push(
    asyncRender
      ? '  async function renderWithProviders(ui: ReactElement) {'
      : '  function renderWithProviders(ui: ReactElement) {'
  );

  if (hasQuery) {
    lines.push('    const queryClient = new QueryClient({');
    lines.push('      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },');
    lines.push('    });');
  }

  // Declared providers (ruckus.json testProviders): setup first, then wrap the component
  // innermost so they can use the router and query client above them.
  let ui = 'ui';
  for (const w of custom) {
    if (w.setup && w.setup.length > 0) {
      lines.push(`    // ${w.name}`);
      for (const statement of w.setup) lines.push(`    ${statement}`);
    }
  }
  const customWraps = custom.filter((w) => w.wrap);
  const hasForm = wrappers.some((w) => w.kind === 'form-provider');
  if (customWraps.length > 0 || hasForm) {
    // FormHost sits closest to the component; declared providers wrap it
    let inner = hasForm ? '<FormHost>{ui}</FormHost>' : '{ui}';
    for (const w of [...customWraps].reverse()) inner = w.wrap!.replace('{children}', inner);
    lines.push(`    const wrapped = ${inner};`);
    ui = 'wrapped';
  }

  let tree = `{${ui}}`;
  const extras: string[] = [];

  if (tanstackRouter) {
    const componentPath = tanstackRouter.componentPath ?? '/';
    const entries = JSON.stringify(tanstackRouter.initialEntries ?? [componentPath]);
    lines.push('    const rootRoute = createRootRoute();');
    lines.push('    const routeTree = rootRoute.addChildren([');
    lines.push(
      `      createRoute({ getParentRoute: () => rootRoute, path: ${singleQuote(componentPath)}, component: () => ${ui} }),`
    );
    if (componentPath !== '/') {
      // Navigation targets render nothing; tests read router.state.location
      lines.push("      createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => null }),");
    }
    lines.push(
      "      createRoute({ getParentRoute: () => rootRoute, path: '$', component: () => null }),"
    );
    lines.push('    ]);');
    lines.push('    const router = createRouter({');
    lines.push('      routeTree,');
    lines.push(`      history: createMemoryHistory({ initialEntries: ${entries} }),`);
    lines.push('    });');
    lines.push('    await router.load();');
    tree = '<RouterProvider router={router} />';
    extras.push('router');
  } else if (memoryRouter) {
    const componentPath = memoryRouter.componentPath ?? '/';
    const entries = JSON.stringify(memoryRouter.initialEntries ?? [componentPath]);
    if (memoryRouter.observeLocation) {
      tree =
        `<MemoryRouter initialEntries={${entries}}><Routes>` +
        `<Route path=${JSON.stringify(componentPath)} element={${ui}} />` +
        `<Route path="*" element={<LocationProbe />} />` +
        `</Routes></MemoryRouter>`;
    } else {
      tree = `<MemoryRouter initialEntries={${entries}}>${tree}</MemoryRouter>`;
    }
  }

  if (hasQuery) {
    tree = `<QueryClientProvider client={queryClient}>${tree}</QueryClientProvider>`;
    extras.push('queryClient');
  }

  // Only declared providers: render the expression itself, not a `{wrapped}` JSX child
  if (tree === `{${ui}}`) tree = ui;

  if (extras.length > 0) {
    lines.push(`    const result = render(${tree});`);
    lines.push(`    return { ...result, ${extras.join(', ')} };`);
  } else {
    lines.push(`    return render(${tree});`);
  }
  lines.push('  }');
  return lines;
}

function renderScenario(
  componentName: string,
  scenario: TestScenarioModel,
  useProviderWrapper = false,
  asyncRender = false
): string[] {
  const isAsync =
    asyncRender ||
    scenario.actions.length > 0 ||
    scenario.assertions.some((a) => a.kind.startsWith('async-'));

  const asyncPrefix = isAsync ? 'async ' : '';
  const lines: string[] = [
    `  // Evidence: ${scenario.evidence.map(formatEvidence).join('; ')}`,
    `  it(${singleQuote(scenario.title)}, ${asyncPrefix}() => {`,
  ];

  // Arrange: local spies / setup statements
  for (const setupItem of scenario.arrangement) {
    lines.push(`    ${setupItem.statement}`);
  }

  // Arrange: per-test mock overrides
  if (scenario.mockOverrides && scenario.mockOverrides.length > 0) {
    for (const override of scenario.mockOverrides) {
      lines.push(`    ${renderMockOverride(override)}`);
    }
  }

  // Ensure any prop marked isMockFn has a named spy variable in scope
  for (const prop of scenario.props) {
    if (!prop.isMockFn) continue;
    const alreadyDeclared = scenario.arrangement.some((a) =>
      new RegExp(`\\bconst\\s+${prop.name}\\b`).test(a.statement)
    );
    if (!alreadyDeclared) {
      lines.push(`    const ${prop.name} = vi.fn();`);
    }
  }

  // Arrange: userEvent instance if interactive actions exist
  const needsUserEvent = scenario.actions.some((a) => USER_EVENT_ACTIONS.has(a.kind));
  if (needsUserEvent) {
    lines.push('    const user = userEvent.setup();');
  }

  // Arrange: render component with props
  const jsxProps = scenario.props
    .map((prop) => `${prop.name}={${prop.isMockFn ? prop.name : prop.expression}}`)
    .join(' ');
  const jsxTag = jsxProps.length > 0 ? `<${componentName} ${jsxProps} />` : `<${componentName} />`;
  const renderFn = useProviderWrapper ? 'renderWithProviders' : 'render';
  const awaitPrefix = useProviderWrapper && asyncRender ? 'await ' : '';
  const capture = scenario.renderResult?.length ? `const { ${scenario.renderResult.join(', ')} } = ` : '';
  lines.push(`    ${capture}${awaitPrefix}${renderFn}(${jsxTag});`);

  // Act: user interactions
  if (scenario.actions.length > 0) {
    lines.push('');
    for (const action of scenario.actions) {
      lines.push(`    ${renderAction(action)}`);
    }
  }

  // Assert: DOM & mock expectations
  if (scenario.assertions.length > 0) {
    lines.push('');
    for (const assertion of scenario.assertions) {
      lines.push(`    ${renderAssertion(assertion)}`);
    }
  }

  lines.push('  });');
  return lines;
}

function renderMockOverride(override: MockBehaviorOverride): string {
  const target = `vi.mocked(${override.exportName})`;
  switch (override.behavior) {
    case 'pending':
      return `${target}.mockReturnValue(new Promise(() => {}));`;
    case 'resolve':
      return `${target}.mockResolvedValue(${override.valueExpression ?? 'undefined'});`;
    case 'reject':
      return `${target}.mockRejectedValue(${override.valueExpression ?? 'new Error("Request failed")'});`;
    case 'reject-once':
      return `${target}.mockRejectedValueOnce(${override.valueExpression ?? 'new Error("Request failed")'});`;
    case 'return':
      return `${target}.mockReturnValue(${override.valueExpression ?? 'undefined'});`;
    default:
      throw new Error(`Unsupported mock behavior: ${String(override.behavior)}`);
  }
}

function renderAction(action: UserActionModel): string {
  const queryExpr = buildTargetQueryExpression(action);

  switch (action.kind) {
    case 'click':
      return `await user.click(${queryExpr});`;
    case 'type':
      return `await user.type(${queryExpr}, ${JSON.stringify(action.value ?? '')});`;
    case 'clear':
      return `await user.clear(${queryExpr});`;
    case 'select':
      return `await user.selectOptions(${queryExpr}, ${JSON.stringify(action.value ?? '')});`;
    case 'submit':
      return `fireEvent.submit(${queryExpr});`;
    case 'wait-text':
      return `await screen.findByText(${JSON.stringify(action.targetQuery)});`;
    default:
      throw new Error(`Unsupported action kind: ${String(action.kind)}`);
  }
}

function buildTargetQueryExpression(action: UserActionModel): string {
  const target = JSON.stringify(action.targetQuery);
  switch (action.queryBy) {
    case 'label':
      return `screen.getByLabelText(${target})`;
    case 'placeholder':
      return `screen.getByPlaceholderText(${target})`;
    case 'text':
      return `screen.getByText(${target})`;
    case 'role':
    default:
      return `screen.getByRole('button', { name: ${target} })`;
  }
}

function renderAssertion(assertion: AssertionModel): string {
  const target = JSON.stringify(assertion.target);

  switch (assertion.kind) {
    case 'visible-text':
      return `expect(screen.getByText(${target})).toBeInTheDocument();`;
    case 'visible-heading':
      return `expect(screen.getByRole('heading', { name: ${target} })).toBeInTheDocument();`;
    case 'async-visible-heading':
      return `expect(await screen.findByRole('heading', { name: ${target} })).toBeInTheDocument();`;
    case 'absent-text':
      return `expect(screen.queryByText(${target})).not.toBeInTheDocument();`;
    case 'async-visible-text':
      return `expect(await screen.findByText(${target})).toBeInTheDocument();`;
    case 'called':
      return `expect(${assertion.target}).toHaveBeenCalledTimes(1);`;
    case 'async-called-times':
      return `await waitFor(() => expect(${assertion.target}).toHaveBeenCalledTimes(${assertion.count ?? 1}));`;
    case 'called-with':
      return `expect(${assertion.target}).toHaveBeenCalledWith(${(assertion.expectedArgs ?? []).join(', ')});`;
    case 'async-called-with':
      return `await waitFor(() => expect(${assertion.target}).toHaveBeenCalledWith(${(assertion.expectedArgs ?? []).join(', ')}));`;
    case 'last-called-with':
      return `expect(${assertion.target}).toHaveBeenLastCalledWith(${(assertion.expectedArgs ?? []).join(', ')});`;
    case 'not-called':
      return `expect(${assertion.target}).not.toHaveBeenCalled();`;
    case 'some-text':
      return `expect(screen.getAllByText(${target})[0]).toBeInTheDocument();`;
    case 'async-some-text':
      return `expect((await screen.findAllByText(${target}))[0]).toBeInTheDocument();`;
    case 'router-path':
      return `await waitFor(() => expect(router.state.location.pathname).toBe(${target}));`;
    case 'location-path':
      // Exact pathname: toHaveTextContent('/') alone would match any path
      return `expect(await screen.findByTestId('ruckus-location')).toHaveTextContent(/^${assertion.target.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$/);`;
    case 'disabled':
      return `expect(screen.getByRole('button', { name: ${target} })).toBeDisabled();`;
    case 'enabled':
      return `expect(screen.getByRole('button', { name: ${target} })).toBeEnabled();`;
    case 'item-count':
      return `expect(screen.getAllByRole('listitem')).toHaveLength(${assertion.count ?? 0});`;
    default:
      throw new Error(`Unsupported assertion kind: ${String(assertion.kind)}`);
  }
}

/** `click-handler at LoginForm.tsx:24-31 (high)`: the file name only, so output is the same on every machine. */
function formatEvidence(evidence: ScenarioEvidence): string {
  const file = evidence.file.split(/[\\/]/).pop();
  const { start, end } = evidence.lines;
  return `${evidence.pattern} at ${file}:${start === end ? start : `${start}-${end}`} (${evidence.confidence})`;
}
