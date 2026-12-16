import type { TestType } from './component-model.js';
import type { Diagnostic } from './diagnostic.js';

export interface ImportModel {
  from: string;
  named?: string[];
  defaultImport?: string;
}

export interface SetupModel {
  statement: string;
}

export interface GeneratedPropValue {
  name: string;
  expression: string;
  isMockFn?: boolean;
}

export interface UserActionModel {
  /** 'wait-text' awaits a visible text before the next action (e.g. an error before Retry). */
  kind: 'click' | 'type' | 'clear' | 'select' | 'submit' | 'wait-text';
  targetQuery: string;
  queryBy?: 'role' | 'label' | 'placeholder' | 'text';
  value?: string;
}

export interface AssertionModel {
  kind:
    | 'visible-text'
    | 'visible-heading'
    | 'absent-text'
    | 'async-visible-text'
    | 'called'
    | 'called-with'
    | 'disabled'
    | 'enabled'
    | 'item-count'
    | 'async-visible-heading'
    | 'async-called-times'
    | 'some-text'
    | 'async-some-text'
    | 'not-called'
    | 'last-called-with'
    | 'async-called-with'
    | 'router-path'
    | 'location-path';
  target: string;
  expectedArgs?: string[];
  count?: number;
}

export interface TestScenarioModel {
  title: string;
  props: GeneratedPropValue[];
  arrangement: SetupModel[];
  actions: UserActionModel[];
  assertions: AssertionModel[];
  mockOverrides?: MockBehaviorOverride[];
  /** Integration: names destructured from renderWithProviders (`router`). */
  renderResult?: string[];
}

export interface TestFileModel {
  componentName: string;
  componentImportPath: string;
  testType: TestType;
  imports: ImportModel[];
  setup: SetupModel[];
  scenarios: TestScenarioModel[];
  diagnostics: Diagnostic[];
  moduleMocks: ModuleMockModel[];
  wrappers?: TestWrapperModel[];
  /** Integration mode: the provider helper is async and every render is awaited. */
  asyncRender?: boolean;
  /** Scenarios that were detected but deliberately not generated, with the reason. */
  skipped?: SkippedScenarioModel[];
}

export interface ModuleMockModel {
  modulePath: string;
  /** Keep the real module and replace only the listed exports (vi.mock + importOriginal). */
  partial?: boolean;
  /** Comment rendered above the vi.mock call explaining why this boundary is mocked. */
  reason?: string;
  namedExports: Array<{
    name: string;
    kind: 'fn' | 'async-fn' | 'hook';
    defaultReturnExpression?: string;
  }>;
  /** The module's default export, mocked and imported under the component's local name. */
  defaultExport?: {
    name: string;
    kind: 'fn' | 'async-fn' | 'hook';
  };
}

export interface MockBehaviorOverride {
  exportName: string;
  behavior: 'pending' | 'resolve' | 'reject' | 'reject-once' | 'return';
  valueExpression?: string;
}

export interface TestWrapperModel {
  kind: 'query-client' | 'memory-router' | 'tanstack-router' | 'form-provider' | 'custom';
  initialEntries?: string[];
  /** Router wrappers: path the component is mounted at (default "/"); other paths render a probe. */
  componentPath?: string;
  /** Router wrappers: navigation is asserted, so the router's location must be observable. */
  observeLocation?: boolean;
  /** kind 'custom': provider name (for the generated comment). */
  name?: string;
  /** kind 'custom': statements run inside renderWithProviders() before rendering. */
  setup?: string[];
  /** kind 'custom': JSX with a {children} slot where the component is rendered. */
  wrap?: string;
}

export interface SkippedScenarioModel {
  title: string;
  reason: string;
}