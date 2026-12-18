import type { Diagnostic } from './diagnostic.js';
import type { TestProviderDefinition } from '../config/test-providers.js';

export type ExportKind = 'named' | 'default';
export type PropKind = 'primitive' | 'function' | 'object' | 'array' | 'union' | 'unsupported';
export type ModeName = 'basic' | 'intermediate' | 'advanced';
export type TestType = 'unit' | 'integration';

/**
 * Version of the ComponentModel / TestFileModel contract. Bump it when a field changes
 * meaning or a required field is added, so stored models and renderers can tell them apart.
 */
export const MODEL_VERSION = 2;

/** 1-based, inclusive line span of the source a model item was read from. */
export interface SourceLines {
  start: number;
  end: number;
}

export interface PropShapeField {
  name: string;
  type: string;
  required: boolean;
}

export interface PropModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  name: string;
  type: string;
  required: boolean;
  kind: PropKind;
  fields?: PropShapeField[];
  unionLiterals?: string[];
  /** Sample value code built from the prop's TypeScript type, for shapes not modeled above. */
  sample?: string;
  /** Advanced: why no value of the prop's type can be built (it is never given a made-up one). */
  noValue?: string;
}

export interface ElementModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  tag: string;
  role?: 'heading' | 'button' | 'paragraph' | 'textbox' | 'combobox' | 'checkbox' | 'form';
  textContent?: string;
  labelText?: string;
  placeholder?: string;
  inputType?: string;
  /** The form field it edits (`name="email"`, or the `name` of its `<FormField>`/`<Controller>`). */
  fieldName?: string;
  /**
   * `{loading ? 'Saving' : 'Save'}`: `textContent` is the idle text; this is the condition
   * and the text shown while it holds (undefined when that text is not fixed).
   */
  textWhen?: { condition: string; text?: string };
  boundProp?: string;
  boundState?: string;
  hasDisabledAttr?: boolean;
  disabledProp?: string;
  disabledState?: string;
  /** Source condition the element renders under (e.g. "isError", "!(isOpen)", "each of items"). */
  visibleWhen?: string;
  /** The element's only content is this expression (`<p>{profile.name}</p>` → "profile.name"). */
  boundExpression?: string;
  /** Text mixed with expressions (`Welcome, {name}`): the static part alone is not the element's text. */
  mixedText?: boolean;
  /** Rendered by `source.map((itemVar) => …)`, for reading item fields from data fixtures. */
  listItem?: { source: string; itemVar: string };
}

export interface StateModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  name: string;
  setterName: string;
  initialValueExpression: string;
  inferredType: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'unknown';
}

export interface ListRenderModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  sourceKind: 'prop' | 'state';
  sourceName: string;
  itemVar: string;
  renderedTag: string;
  itemFields: string[]; // e.g., ['title'] when rendering item.title
  /** Fields rendered as text (`<li>{item.label}</li>`), not only used in attributes (`key={item.id}`). */
  displayFields?: string[];
  /** When the list is on screen (same notation as ElementModel.visibleWhen). */
  visibleWhen?: string;
}

export interface AsyncFlowModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  trigger: 'mount' | 'submit' | 'click';
  sourceDependency?: string; // e.g., 'fetchUsers' or 'useLogin'
  loadingText?: string;
  errorText?: string;
  successPropOrState?: string;
  /** Named handler that starts the flow (e.g. "handleSave"); undefined for mount effects. */
  handlerName?: string;
}

export interface InteractionModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  event: 'onClick' | 'onChange' | 'onSubmit';
  elementTag: string;
  elementText?: string;
  handlerProp?: string;
  /** Local handler identifier (e.g. "handleSave") when the handler is a named function. */
  handlerName?: string;
  visibleWhen?: string;
}

export interface ConditionModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  kind: 'logical-and' | 'ternary';
  conditionProp: string;
  renderedTag: string;
  renderedText?: string;
  boundProp?: string;
}

export interface DependencyModel {
  source: string;
  specifiers: string[];
  supportedInBasic: boolean;
  /** Resolved to a project file (relative import or tsconfig alias), not a package. */
  local?: boolean;
  /** Mock only `specifiers` and keep the module's other exports real (vi.mock + importOriginal). */
  partialMock?: boolean;
  /** Local name of the default import (`import api from './api'`), also listed in `specifiers`. */
  defaultSpecifier?: string;
  /** Absolute path of the project file, when `local`. */
  resolvedFile?: string;
  /** Imports rendered through a member tag (`<Ctx.Provider>`): kept real in the mock. */
  keepReal?: string[];
}

export interface ComponentModel {
  modelVersion: number;
  /** Lines of the component function. */
  lines?: SourceLines;
  name: string;
  sourcePath: string;
  exportKind: ExportKind;
  props: PropModel[];
  elements: ElementModel[];
  interactions: InteractionModel[];
  conditions: ConditionModel[];
  lists: ListRenderModel[];
  state: StateModel[];
  effects: string[];
  dependencies: DependencyModel[];
  providers: string[];
  providerRequirements?: ProviderRequirementModel[];
  hookBindings?: HookBindingModel[];
  asyncFlows: AsyncFlowModel[];
  diagnostics: Diagnostic[];
  /** Hooks used by rendered child components (Advanced): mocked in unit, provided in integration. */
  descendantHooks?: DescendantHookModel[];
  /** Provider requirements of rendered child components (Advanced integration). */
  descendantProviderRequirements?: ProviderRequirementModel[];
  /** Project hooks of no modeled kind, mocked in unit tests with a value built from their type. */
  pageHooks?: HookBindingModel[];
  /**
   * Package components rendered by the target or its children that only work under a
   * provider (`<Authenticated>` needs `<Refine>`), when that provider is not rendered with them.
   */
  providerBoundElements?: ProviderBoundElementModel[];
  /** `navigate(...)` calls and what triggers them (Advanced). */
  navigations?: NavigationModel[];
  /**
   * Planner-only: values the generated test controls (mocked hook results, store state),
   * used to decide which conditionally rendered elements are on screen. Never set by analyzers.
   */
  renderEnv?: Record<string, unknown>;
}

export interface ProviderBoundElementModel {
  /** Tag as written (`Authenticated`). */
  tag: string;
  /** Package it is imported from (`@refinedev/core`). */
  source: string;
  /** Provider component it needs above it (`Refine`). */
  provider: string;
  /** File that renders it (the target, or a child component). */
  file: string;
  lines?: SourceLines;
  /**
   * A hook (`useLogin`) called by a project hook the component runs (`useLoginPage`), with
   * the chain of hooks that leads to it. Only integration tests run it for real.
   */
  hookChain?: string[];
  /** A project hook reading React Context that throws outside its provider (`useProfile`). */
  throwsOutsideProvider?: boolean;
  /** The context it reads (`BreadcrumbContext`) and the file that creates it. */
  contextName?: string;
  contextFile?: string;
  /** The exported component that renders `<BreadcrumbContext.Provider>`, when found. */
  providerComponent?: string;
  /** Where to import it from: the hook's own import (`@/providers`) when that re-exports it. */
  providerImport?: string;
  providerFile?: string;
  /** It takes required props besides `children`. */
  providerNeedsProps?: boolean;
}

/** A hook called by a child component that the target renders (directly or further down). */
export interface DescendantHookModel extends HookBindingModel {
  /** The child component file that imports the hook. */
  fromFile: string;
  /** Resolved project file of `source` (local modules only). */
  moduleFile?: string;
  /** Other names the child imports from the same module (decides partial mocks). */
  siblingSpecifiers: string[];
  /** Name the module exports the hook under (differs from `hookName` for `{ useA as useB }`). */
  exportName: string;
}

export interface ConditionModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  kind: 'logical-and' | 'ternary';
  conditionProp: string;
  renderedTag: string;
  renderedText?: string;
  boundProp?: string;
  falseRenderedTag?: string;
  falseRenderedText?: string;
}

export interface ModeProfile {
  name: ModeName;
  analyzers: string[];
  scenarioStrategies: string[];
  allowedTestTypes: TestType[];
  allowProviderPlanning: boolean;
  allowAsyncWorkflows: boolean;
}

export const MODE_PROFILES: Record<ModeName, ModeProfile> = {
  basic: {
    name: 'basic',
    analyzers: ['component', 'primitive-props', 'basic-jsx', 'click-interaction', 'logical-and'],
    scenarioStrategies: ['render-value', 'conditional-and', 'button-click', 'button-disabled'],
    allowedTestTypes: ['unit'],
    allowProviderPlanning: false,
    allowAsyncWorkflows: false,
  },
  intermediate: {
    name: 'intermediate',
    analyzers: [
      'component',
      'primitive-props',
      'selected-complex-props',
      'basic-jsx',
      'forms-and-lists',
      'local-state',
      'selected-mocks',
      'single-async',
    ],
    scenarioStrategies: [
      'render-value',
      'conditional-and',
      'ternary-branch',
      'list-map',
      'form-interaction',
      'state-transition',
      'mocked-dependency',
      'async-states',
    ],
    allowedTestTypes: ['unit'],
    allowProviderPlanning: false,
    allowAsyncWorkflows: true,
  },
  advanced: {
    name: 'advanced',
    analyzers: [
      'component',
      'primitive-props',
      'selected-complex-props',
      'basic-jsx',
      'forms-and-lists',
      'local-state',
      'selected-mocks',
      'multi-async',
      'providers-and-routing',
      'stores-and-queries',
    ],
    scenarioStrategies: [
      'render-value',
      'conditional-and',
      'ternary-branch',
      'list-map',
      'form-interaction',
      'state-transition',
      'mocked-dependency',
      'async-states',
      'provider-integration',
      'retry-and-empty',
    ],
    allowedTestTypes: ['unit', 'integration'],
    allowProviderPlanning: true,
    allowAsyncWorkflows: true,
  },
};

// Add these interfaces alongside the existing ones in src/model/component-model.ts

export type ProviderKind = 'router' | 'query-client' | 'i18n' | 'context' | 'store' | 'form' | 'custom';

export interface ProviderRequirementModel {
  kind: ProviderKind;
  sourcePackage: string;
  hooksUsed: string[];
  /** kind 'custom': the ruckus.json testProviders entry that covers this import. */
  customProvider?: TestProviderDefinition;
}

export type HookBindingKind =
  | 'query'
  | 'mutation'
  | 'router'
  | 'store'
  | 'session'
  | 'i18n'
  | 'context'
  | 'custom'
  /** A project hook of no modeled kind (a page's view-model hook): mocked in unit tests. */
  | 'page';

export interface HookBindingModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  hookName: string;
  source: string;
  kind: HookBindingKind;
  assignedVar?: string; // e.g., "loginMutation"
  destructuredProps?: string[]; // e.g., ["login", "requireMfa", "status"]
  /** Destructured local name → field it reads, when renamed (`{ data: profile }` → profile: data). */
  destructuredFields?: Record<string, string>;
  /** `useStore((s) => s.status)`: the field the selector reads. */
  selectorField?: string;
  loadingText?: string; // e.g., "Signing in..."
  errorText?: string; // e.g., "Failed to login. Please check your credentials."
  retryText?: string; // accessible name of a button that calls refetch(), e.g. "Retry"
  /** kind 'custom': the ruckus.json testProviders entry that covers this hook. */
  customProvider?: TestProviderDefinition;
  /** Integration-mode analysis: what sits behind this hook and how it can be tested for real. */
  integration?: HookIntegrationModel;
  /** Query/mutation: sample of the `data` the hook returns (unit success, empty and navigation). */
  dataFixture?: FixtureModel;
  /** Query: the `enabled` option passed to the hook (`!!profile`), for dependent requests. */
  enabledExpression?: string;
  /** Export name when the hook is imported under another name (`{ useA as useB }`). */
  importedName?: string;
  /** Source span of the hook call in the component file (type lookups). */
  callSpan?: [number, number];
  /** kind 'page': the resting value its unit-test mock returns (`value: undefined` when unused). */
  resultFixture?: FixtureModel;
}

export interface NetworkBoundaryModel {
  /** `fetchUsers`, or `authProvider.forgotPassword` for a method of an exported object. */
  exportName: string;
  /** A method of an exported object: the export (`authProvider`) and the method (`forgotPassword`). */
  objectExport?: string;
  member?: string;
  /** From a useMutation (sent on submit) or a query (sent on mount). */
  trigger?: 'mount' | 'submit';
  moduleFile: string; // absolute path
  evidence: string;
  /** What the request function resolves to (integration success scenarios). */
  response?: FixtureModel;
}

/**
 * A sample value for data the test controls: built from the TypeScript type, or taken
 * from ruckus.json "fixtures". `value` may contain FixtureExpr leaves (`new Date(...)`).
 */
export interface FixtureModel {
  value?: unknown;
  /** Built from the TypeScript type, declared in ruckus.json, or read from the hook's source. */
  source?: 'type' | 'config' | 'source';
  /** Why no value could be built (shown in skipped scenarios). */
  unavailable?: string;
  /** The value can never be null/undefined (a transformed result is still truthy). */
  nonNullable?: boolean;
  /**
   * No value can stand in: part of it is a package object with behavior (a react-hook-form
   * form, a mutation), so a ruckus.json fixture, which is plain JSON, cannot either.
   */
  needsRealObject?: boolean;
}

/** A condition on data a callback receives: `data.kind === 'authenticated'`, `data.user`. */
export interface DataConstraint {
  path: string[];
  equals?: unknown;
  notEquals?: unknown;
  truthy?: boolean;
}

export interface NavigationModel {
  /** Where the analyzer read it (evidence for scenarios built from it). */
  lines?: SourceLines;
  /** Source of the call, for messages: `navigate({ to: '/' })`. */
  callText: string;
  /** Matchers for toHaveBeenCalledWith: `{ to: "/" }`, `expect.objectContaining({ to: "/tasks" })`. */
  expectedArgs?: string[];
  /** Literal pathname the real router ends on, when it has no params. */
  targetPath?: string;
  /** Local name of the navigate function (`navigate`) and the hook it came from. */
  navigateVar: string;
  routerHook: string;
  /** How the user starts it: submitting the form, or clicking a button. */
  start?: { event: 'onSubmit' } | { event: 'onClick'; buttonText: string };
  /** The mutation whose success leads to the call, when there is one. */
  afterMutation?: {
    hookName: string;
    via: 'onSuccess' | 'mutateAsync';
    /** Conditions on the mutation result on the way to the call. */
    constraints: DataConstraint[];
    /** Hook data (unit) and request response (integration) that satisfy the constraints. */
    data?: FixtureModel;
    response?: FixtureModel;
  };
  /** Other conditions on the way to the call, in component scope (evaluated per test). */
  conditions: string[];
  /** Set when the call cannot be tested: why. */
  unsupported?: string;
}

export interface HookIntegrationModel {
  /** Project file the hook was resolved to (undefined for package hooks). */
  moduleFile?: string;
  moduleKind: 'server-state' | 'zustand-store' | 'context' | 'package' | 'unknown';
  networkBoundaries: NetworkBoundaryModel[];
  storeResetExport?: string;
  /** Zustand store: literal initial values (`status: 'idle'`, `user: null`); non-literals omitted. */
  initialState?: Record<string, unknown>;
  /** Query/mutation: the component receives the request's result unchanged (no select/adapter). */
  passthrough?: boolean;
  /** Query/mutation: what transforms the result first (`authAdapter`, `toLoginResultModel`). */
  transformedBy?: string;
  unresolvedReason?: string;
}