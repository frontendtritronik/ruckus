import type { SourceLines, TestType } from './component-model.js';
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

export type EvidenceConfidence = 'high' | 'medium' | 'low';

/**
 * Why a scenario exists: the source it was read from, the pattern recognized there, and how
 * directly the assertion follows from it.
 *   high   - the asserted text, label or call is written in the source, and the test controls
 *            every value it depends on (props, local state, mocked boundaries);
 *   medium - the assertion also relies on a value the generator chose for a mock (a fixture
 *            built from a type or from a hook's source); a value declared in ruckus.json
 *            "fixtures" is the developer's own and keeps the scenario high;
 *   low    - inferred; never rendered as a test, only reported as a draft.
 */
export interface ScenarioEvidence {
  /** Recognized pattern, e.g. 'conditional-render', 'click-handler', 'mutation-hook'. */
  pattern: string;
  /** Source file the pattern was found in (absolute path). */
  file: string;
  lines: SourceLines;
  confidence: EvidenceConfidence;
}

export interface TestScenarioModel {
  title: string;
  /** Required: at least one entry pointing at the source the scenario was built from. */
  evidence: ScenarioEvidence[];
  props: GeneratedPropValue[];
  arrangement: SetupModel[];
  actions: UserActionModel[];
  assertions: AssertionModel[];
  mockOverrides?: MockBehaviorOverride[];
  /** Integration: names destructured from renderWithProviders (`router`). */
  renderResult?: string[];
}

export interface TestFileModel {
  /** MODEL_VERSION the planner produced this model with. */
  modelVersion: number;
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
    /**
     * The export is an object: keep the real one and replace only these methods with
     * `vi.fn()` (`authProvider: { ...actual.authProvider, forgotPassword: vi.fn() }`).
     */
    methods?: string[];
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
  /**
   * kind 'form-provider': component props the host's real form is passed to
   * (`form: UseFormReturn` → the form, `control: Control` → its control).
   */
  formProps?: Record<string, 'form' | 'control'>;
}

export interface SkippedScenarioModel {
  title: string;
  reason: string;
}