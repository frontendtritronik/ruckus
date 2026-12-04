import type { Diagnostic } from './diagnostic.js';
import type { TestProviderDefinition } from '../config/test-providers.js';

export type ExportKind = 'named' | 'default';
export type PropKind = 'primitive' | 'function' | 'object' | 'array' | 'union' | 'unsupported';
export type ModeName = 'basic' | 'intermediate' | 'advanced';
export type TestType = 'unit' | 'integration';

export interface PropShapeField {
  name: string;
  type: string;
  required: boolean;
}

export interface PropModel {
  name: string;
  type: string;
  required: boolean;
  kind: PropKind;
  fields?: PropShapeField[];
  unionLiterals?: string[];
}

export interface ElementModel {
  tag: string;
  role?: 'heading' | 'button' | 'paragraph' | 'textbox' | 'combobox' | 'checkbox' | 'form';
  textContent?: string;
  labelText?: string;
  placeholder?: string;
  inputType?: string;
  boundProp?: string;
  boundState?: string;
  hasDisabledAttr?: boolean;
  disabledProp?: string;
  disabledState?: string;
  /** Source condition the element renders under (e.g. "isError", "!(isOpen)", "each of items"). */
  visibleWhen?: string;
}

export interface StateModel {
  name: string;
  setterName: string;
  initialValueExpression: string;
  inferredType: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'unknown';
}

export interface ListRenderModel {
  sourceKind: 'prop' | 'state';
  sourceName: string;
  itemVar: string;
  renderedTag: string;
  itemFields: string[]; // e.g., ['title'] when rendering item.title
}

export interface AsyncFlowModel {
  trigger: 'mount' | 'submit' | 'click';
  sourceDependency?: string; // e.g., 'fetchUsers' or 'useLogin'
  loadingText?: string;
  errorText?: string;
  successPropOrState?: string;
  /** Named handler that starts the flow (e.g. "handleSave"); undefined for mount effects. */
  handlerName?: string;
}

export interface InteractionModel {
  event: 'onClick' | 'onChange' | 'onSubmit';
  elementTag: string;
  elementText?: string;
  handlerProp?: string;
  /** Local handler identifier (e.g. "handleSave") when the handler is a named function. */
  handlerName?: string;
  visibleWhen?: string;
}

export interface ConditionModel {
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
}

export interface ComponentModel {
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
}

export interface ConditionModel {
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
  | 'custom';

export interface HookBindingModel {
  hookName: string;
  source: string;
  kind: HookBindingKind;
  assignedVar?: string; // e.g., "loginMutation"
  destructuredProps?: string[]; // e.g., ["login", "requireMfa", "status"]
  loadingText?: string; // e.g., "Signing in..."
  errorText?: string; // e.g., "Failed to login. Please check your credentials."
  retryText?: string; // accessible name of a button that calls refetch(), e.g. "Retry"
  /** kind 'custom': the ruckus.json testProviders entry that covers this hook. */
  customProvider?: TestProviderDefinition;
  /** Integration-mode analysis: what sits behind this hook and how it can be tested for real. */
  integration?: HookIntegrationModel;
}

export interface NetworkBoundaryModel {
  exportName: string;
  moduleFile: string; // absolute path
  evidence: string;
}

export interface HookIntegrationModel {
  /** Project file the hook was resolved to (undefined for package hooks). */
  moduleFile?: string;
  moduleKind: 'server-state' | 'zustand-store' | 'context' | 'package' | 'unknown';
  networkBoundaries: NetworkBoundaryModel[];
  storeResetExport?: string;
  unresolvedReason?: string;
}