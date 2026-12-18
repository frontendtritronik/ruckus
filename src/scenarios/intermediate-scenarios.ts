import type {
  AsyncFlowModel,
  ComponentModel,
  ConditionModel,
  ElementModel,
  PropModel,
  PropShapeField,
} from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import type {
  AssertionModel,
  GeneratedPropValue,
  ImportModel,
  MockBehaviorOverride,
  ModuleMockModel,
  SetupModel,
  SkippedScenarioModel,
  TestFileModel,
  TestScenarioModel,
  TestWrapperModel,
  UserActionModel,
} from '../model/test-model.js';
import { rebaseModuleSpecifier } from '../renderer/import-path.js';
import { isVisible, withRenderEnv } from './visibility.js';
import { browserApiStubs } from './browser-stubs.js';
import { addPageHookClickScenarios, pageHookDefault, pageHookEnv, pageHookRefusals } from './page-hook-scenarios.js';
import { evidenceAt, visibilityConfidence } from './evidence.js';
import { MODEL_VERSION } from '../model/component-model.js';

export interface IntermediateScenarioPlanResult {
  testFileModel: TestFileModel | null;
  diagnostics: Diagnostic[];
}

export function planIntermediateScenarios(
  component: ComponentModel,
  componentImportPath: string,
  testFilePath?: string
): IntermediateScenarioPlanResult {
  const diagnostics: Diagnostic[] = [...component.diagnostics];

  // Safe Rejection: abort if analyzer emitted any blocking errors
  if (diagnostics.some((d) => d.severity === 'error')) {
    return {
      testFileModel: null,
      diagnostics,
    };
  }

  // Mocked project hooks whose result the component reads return a resting value built
  // from their type; a result that cannot be built safely refuses the test.
  const pageHooks = component.pageHooks ?? [];
  const refusals = pageHookRefusals(pageHooks);
  if (refusals.length > 0) {
    return { testFileModel: null, diagnostics: [...diagnostics, ...refusals] };
  }

  const moduleMocks = buildModuleMocks(component, testFilePath);
  const imports = buildFileImports(component, componentImportPath, moduleMocks);
  const setup: SetupModel[] = [
    ...browserApiStubs(component, 'relative'),
    ...(moduleMocks.length > 0 ? [{ statement: 'vi.clearAllMocks();' }] : []),
  ];
  // A test's override of a hook's result must not leak into the next test
  for (const binding of pageHooks) {
    const value = pageHookDefault(binding);
    if (value) setup.push({ statement: `vi.mocked(${binding.hookName}).mockReturnValue((${value}) as any);` });
  }

  const view = withRenderEnv(component, pageHookEnv(pageHooks));
  const scenarios: TestScenarioModel[] = [];
  const skipped: SkippedScenarioModel[] = [];

  // 1-6. props, conditionals, lists, forms, buttons, local state transitions
  addIntermediateCoreScenarios(view, scenarios, skipped);
  addPageHookClickScenarios(view, pageHooks, scenarios, skipped);

  // 7. mocked-dependency & async-states: loading, success, and error flows
  addAsyncFlowScenarios(view, moduleMocks, scenarios, skipped);

  // Baseline smoke scenario if no specific observable assertions were generated
  if (scenarios.length === 0) {
    const base = buildRequiredPropsAndArrangement(component.props);
    scenarios.push({
      title: `renders ${component.name}`,
      evidence: [evidenceAt(component, 'component-render', component)],
      props: base.props,
      arrangement: base.arrangement,
      actions: [],
      assertions: [],
    });
  }

  const formHost = formHostWrapper(component.props);
  if (formHost) imports.push({ from: 'react-hook-form', named: ['FormProvider', 'useForm'] });

  return {
    testFileModel: {
      modelVersion: MODEL_VERSION,
      componentName: component.name,
      componentImportPath,
      testType: 'unit',
      imports,
      setup,
      scenarios,
      diagnostics,
      moduleMocks,
      wrappers: formHost ? [formHost] : undefined,
      skipped: uniqueSkips(skipped, scenarios).length > 0 ? uniqueSkips(skipped, scenarios) : undefined,
    },
    diagnostics,
  };
}

/**
 * Scenario strategies shared by Intermediate and Advanced (Advanced composes these with its
 * hook/provider scenarios). Order is part of the generated-output contract.
 */
export function addIntermediateCoreScenarios(
  component: ComponentModel,
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  // 1. render-value: required displayed props (primitives, unions, object fields)
  addDisplayedPropScenarios(component, scenarios, skipped);
  // 2. conditional-and & ternary-branch: && and ? : branches
  addConditionalScenarios(component, scenarios, skipped);
  // 3. list-map: .map() array rendering
  addListRenderScenarios(component, scenarios, skipped);
  // 4. form-interaction: typing into controls & submitting forms
  addFormInteractionScenarios(component, scenarios);
  // 5. button click callbacks & boolean disabled props
  addButtonScenarios(component, scenarios, skipped);
  // 6. state-transition: local useState toggling button disabled state
  addStateTransitionScenarios(component, scenarios);
}

function buildFileImports(
  component: ComponentModel,
  componentImportPath: string,
  moduleMocks: ModuleMockModel[]
): ImportModel[] {
  const imports: ImportModel[] = [
    component.exportKind === 'default'
      ? { from: componentImportPath, defaultImport: component.name }
      : { from: componentImportPath, named: [component.name] },
  ];

  for (const mock of moduleMocks) {
    const names = mock.namedExports.map((e) => e.name);
    if (names.length > 0 || mock.defaultExport) {
      imports.push({
        from: mock.modulePath,
        named: names.length > 0 ? names : undefined,
        defaultImport: mock.defaultExport?.name,
      });
    }
  }

  return imports;
}

function buildModuleMocks(component: ComponentModel, testFilePath?: string): ModuleMockModel[] {
  const asyncDeps = new Set(
    component.asyncFlows
      .map((flow) => flow.sourceDependency)
      .filter((dep): dep is string => Boolean(dep))
  );

  const kindOf = (specifier: string): 'async-fn' | 'hook' | 'fn' =>
    asyncDeps.has(specifier) ? 'async-fn' : /^use[A-Z]/.test(specifier) ? 'hook' : 'fn';

  const pageDefaults = new Map(
    (component.pageHooks ?? []).map((b) => [b.hookName, pageHookDefault(b)] as const)
  );
  // `<BreadcrumbContext.Provider>`: imports rendered through a member tag stay real
  const memberTagObjects = new Set(component.dependencies.flatMap((d) => d.keepReal ?? []));
  return component.dependencies
    .filter((dep) => dep.specifiers.some((s) => !memberTagObjects.has(s)))
    .map((dep) => ({
      partial: dep.partialMock || (dep.keepReal?.length ?? 0) > 0 || undefined,
      // vi.mock resolves relative to the test file, which may live elsewhere (--output)
      modulePath: testFilePath
        ? rebaseModuleSpecifier(dep.source, component.sourcePath, testFilePath)
        : dep.source,
      namedExports: dep.specifiers
        .filter((specifier) => specifier !== dep.defaultSpecifier && !memberTagObjects.has(specifier))
        .map((specifier) => ({
          name: specifier,
          kind: kindOf(specifier),
          defaultReturnExpression: pageDefaults.get(specifier),
        })),
      // `import api from './api'` needs `default` in the mock factory, not a named `api`
      defaultExport: dep.defaultSpecifier
        ? { name: dep.defaultSpecifier, kind: kindOf(dep.defaultSpecifier) }
        : undefined,
    }));
}

function addDisplayedPropScenarios(
  component: ComponentModel,
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const propByName = new Map(component.props.map((p) => [p.name, p]));
  const seenTargets = new Set<string>();

  const baseline = buildRequiredPropsAndArrangement(component.props);
  for (const el of component.elements) {
    if (!el.boundProp) continue;
    const [rootName, boundField] = el.boundProp.split('.');
    const root = propByName.get(rootName ?? '');
    const asserted = boundField
      ? root?.required && root.kind === 'object'
      : root?.required && root.kind !== 'function' && root.type !== 'boolean';
    if (!asserted || seenTargets.has(el.boundProp)) continue;
    const title = `renders ${el.boundProp}`;
    // `({count} permissions)`: the value is part of a longer text, so an exact match on it fails
    if (el.mixedText) {
      skipped.push({ title, reason: MIXED_TEXT_REASON });
      continue;
    }
    if (!isRenderedWith(el.visibleWhen, component, baseline.props)) {
      skipped.push({ title, reason: hiddenReason(el.visibleWhen) });
      continue;
    }

    // Direct prop binding (e.g. boundProp === 'title')
    if (propByName.has(el.boundProp)) {
      const prop = propByName.get(el.boundProp)!;

      const expectedText = getExpectedDisplayTextForProp(prop, 1);
      if (!expectedText) continue;
      seenTargets.add(el.boundProp);

      const base = buildRequiredPropsAndArrangement(component.props);
      // The same sample text in another prop (`columns[0].title`) would match twice
      if (sampleTextElsewhere(expectedText, base.props, prop.name)) {
        skipped.push({ title, reason: repeatedSampleReason(expectedText) });
        continue;
      }
      scenarios.push({
        title: `renders ${prop.name}`,
        evidence: [evidenceAt(component, 'prop-render', el, visibilityConfidence(component, el.visibleWhen))],
        props: base.props,
        arrangement: base.arrangement,
        actions: [],
        assertions: [{ kind: 'visible-text', target: expectedText }],
      });
      continue;
    }

    // Object property binding (e.g. boundProp === 'user.name')
    const [rootPropName, fieldName] = el.boundProp.split('.');
    if (rootPropName && fieldName && propByName.has(rootPropName)) {
      const rootProp = propByName.get(rootPropName)!;
      seenTargets.add(el.boundProp);

      const field = rootProp.fields?.find((f) => f.name === fieldName);
      const expectedText = field
        ? getExpectedFieldDisplayText(field, 1)
        : `Test ${fieldName}`;

      const base = buildRequiredPropsAndArrangement(component.props);
      if (sampleTextElsewhere(expectedText, base.props, rootPropName)) {
        skipped.push({ title, reason: repeatedSampleReason(expectedText) });
        continue;
      }
      scenarios.push({
        title: `renders ${el.boundProp}`,
        evidence: [evidenceAt(component, 'prop-field-render', el, visibilityConfidence(component, el.visibleWhen))],
        props: base.props,
        arrangement: base.arrangement,
        actions: [],
        assertions: [{ kind: 'visible-text', target: expectedText }],
      });
    }
  }
}

const MIXED_TEXT_REASON =
  'the value is part of a longer text (`({count} permissions)`), so an exact text match would fail.';

function repeatedSampleReason(text: string): string {
  return `its sample text "${text}" also appears in another prop, so the text would match more than once.`;
}

/** Why an element is not asserted: the condition it renders under is not true in the test. */
export function hiddenReason(visibleWhen: string | undefined): string {
  if (visibleWhen === 'false' || /(?:^|&& )false$/.test(visibleWhen ?? '')) {
    return 'it is inside overlay content (a popover, dialog, menu or select) that is closed when the test renders.';
  }
  return `it is only rendered when \`${visibleWhen}\`, which the test's props and mocks do not make true.`;
}

/** One entry per title, the first reason found winning; none for a scenario generated after all. */
export function uniqueSkips(skipped: SkippedScenarioModel[], scenarios: TestScenarioModel[]): SkippedScenarioModel[] {
  const seen = new Set(scenarios.map((s) => s.title));
  return skipped.filter((s) => (seen.has(s.title) ? false : (seen.add(s.title), true)));
}

function sampleTextElsewhere(text: string, props: GeneratedPropValue[], ownProp: string): boolean {
  const literal = JSON.stringify(text);
  return props.some((p) => p.name !== ownProp && p.expression.includes(literal));
}

function addConditionalScenarios(
  component: ComponentModel,
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const propByName = new Map(component.props.map((p) => [p.name, p]));

  for (const cond of component.conditions) {
    const condProp = propByName.get(cond.conditionProp);
    if (!condProp) continue;
    // Advanced found no value of the prop's type to pass, and a made-up one is not used
    const valueless = [condProp, cond.boundProp ? propByName.get(cond.boundProp) : undefined].find((p) => p?.noValue);
    if (valueless) {
      skipped.push({
        title: cond.kind === 'ternary' ? `renders truthy branch when ${cond.conditionProp} is true` : `renders ${cond.conditionProp} when provided`,
        reason: `it needs a value for "${valueless.name}", and ${valueless.noValue}`,
      });
      continue;
    }

    if (cond.kind === 'logical-and') {
      const targetProp = cond.boundProp ? propByName.get(cond.boundProp) : condProp;
      // The branch's own text, or the prop it renders (`{note && <p>{note}</p>}`). A branch that
      // shows neither (`{url && <img src={url} />}`, `{x && <b>{t('k')}</b>}`) has nothing to assert.
      const expectedText =
        cond.renderedText ??
        (cond.boundProp && targetProp ? getExpectedDisplayTextForProp(targetProp, 1) : undefined);

      if (!expectedText) {
        skipped.push({
          title: `renders ${cond.conditionProp} when provided`,
          reason: 'the branch shows no text of its own (an image, icon or computed text), so there is nothing to find on screen.',
        });
        continue;
      }

      // Shown branch
      const shownOverrides: Record<string, GeneratedPropValue> = {
        [cond.conditionProp]: buildDefaultPropValue(condProp, 1),
      };
      if (cond.boundProp && targetProp && cond.boundProp !== cond.conditionProp) {
        shownOverrides[cond.boundProp] = buildDefaultPropValue(targetProp, 1);
      }
      const shownBase = buildRequiredPropsAndArrangement(component.props, shownOverrides);

      scenarios.push({
        title: `renders ${cond.conditionProp} when provided`,
        evidence: [evidenceAt(component, 'conditional-render', cond)],
        props: shownBase.props,
        arrangement: shownBase.arrangement,
        actions: [],
        assertions: [{ kind: 'visible-text', target: expectedText }],
      });

      // Hidden branch
      const hiddenBase = buildRequiredPropsAndArrangement(
        component.props,
        condProp.required
          ? { [cond.conditionProp]: { name: cond.conditionProp, expression: 'false' } }
          : {},
        condProp.required ? undefined : new Set([cond.conditionProp])
      );

      scenarios.push({
        title: `hides ${cond.conditionProp} when absent`,
        evidence: [evidenceAt(component, 'conditional-render', cond)],
        props: hiddenBase.props,
        arrangement: hiddenBase.arrangement,
        actions: [],
        assertions: [{ kind: 'absent-text', target: expectedText }],
      });
    } else if (cond.kind === 'ternary') {
      addTernaryScenarios(component, cond, condProp, scenarios);
    }
  }
}

function addTernaryScenarios(
  component: ComponentModel,
  cond: ConditionModel,
  condProp: PropModel,
  scenarios: TestScenarioModel[]
): void {
  const trueText = cond.renderedText;
  const falseText = cond.falseRenderedText;
  if (!trueText && !falseText) return;

  // Truthy branch
  const truthyExpr =
    condProp.type === 'boolean' ? 'true' : buildDefaultPropValue(condProp, 1).expression;
  const truthyBase = buildRequiredPropsAndArrangement(component.props, {
    [cond.conditionProp]: { name: cond.conditionProp, expression: truthyExpr },
  });

  const truthyAssertions: AssertionModel[] = [];
  if (trueText) truthyAssertions.push({ kind: 'visible-text', target: trueText });
  if (falseText) truthyAssertions.push({ kind: 'absent-text', target: falseText });

  scenarios.push({
    title: `renders truthy branch when ${cond.conditionProp} is true`,
    evidence: [evidenceAt(component, 'ternary-render', cond)],
    props: truthyBase.props,
    arrangement: truthyBase.arrangement,
    actions: [],
    assertions: truthyAssertions,
  });

  // Falsy branch
  const falsyExpr = condProp.type === 'boolean' ? 'false' : '""';
  const falsyBase = buildRequiredPropsAndArrangement(component.props, {
    [cond.conditionProp]: { name: cond.conditionProp, expression: falsyExpr },
  });

  const falsyAssertions: AssertionModel[] = [];
  if (falseText) falsyAssertions.push({ kind: 'visible-text', target: falseText });
  if (trueText) falsyAssertions.push({ kind: 'absent-text', target: trueText });

  scenarios.push({
    title: `renders falsy branch when ${cond.conditionProp} is false`,
    evidence: [evidenceAt(component, 'ternary-render', cond)],
    props: falsyBase.props,
    arrangement: falsyBase.arrangement,
    actions: [],
    assertions: falsyAssertions,
  });
}

function addListRenderScenarios(
  component: ComponentModel,
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const propByName = new Map(component.props.map((p) => [p.name, p]));

  const seen = new Set<string>();
  for (const list of component.lists) {
    if (list.sourceKind !== 'prop') continue;
    const arrayProp = propByName.get(list.sourceName);
    if (!arrayProp || arrayProp.kind !== 'array') continue;
    const key = `${list.sourceName}\0${list.itemVar}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const title = `renders items from ${list.sourceName}`;
    if (!list.renderedTag) {
      // items without an element of their own merge into one text
      skipped.push({ title, reason: 'its items have no element of their own (a fragment or plain text), so their texts merge into one.' });
      continue;
    }

    const assertions: AssertionModel[] = [];
    // The field shown as text; one used only in attributes (`key={item.id}`, `value=…`) is not on screen
    const displayFieldName = list.displayFields
      ? list.displayFields[0]
      : (list.itemFields.find((f) => f !== 'id') ?? list.itemFields[0]);
    if (list.displayFields && !displayFieldName && list.itemFields.length > 0) {
      skipped.push({ title, reason: 'no field of its items is rendered as text (they are used in attributes only).' });
      continue;
    }

    if (displayFieldName && arrayProp.fields) {
      const field = arrayProp.fields.find((f) => f.name === displayFieldName);
      if (field) {
        assertions.push(
          { kind: 'visible-text', target: getExpectedFieldDisplayText(field, 1) },
          { kind: 'visible-text', target: getExpectedFieldDisplayText(field, 2) }
        );
      }
    } else if (!displayFieldName && arrayItemsAreText(arrayProp)) {
      assertions.push(
        { kind: 'visible-text', target: `Test ${list.sourceName} 1` },
        { kind: 'visible-text', target: `Test ${list.sourceName} 2` }
      );
    }

    if (assertions.length === 0) {
      skipped.push({ title, reason: `the type of the items of "${list.sourceName}" is not known, so their text cannot be predicted.` });
      continue;
    }

    const base = buildRequiredPropsAndArrangement(component.props, {
      [arrayProp.name]: buildDefaultPropValue(arrayProp, 1),
    });
    // Inside a closed popover/dialog, or under a condition the test does not set
    if (!isRenderedWith(list.visibleWhen, component, base.props)) {
      skipped.push({ title, reason: hiddenReason(list.visibleWhen) });
      continue;
    }

    scenarios.push({
      title,
      evidence: [evidenceAt(component, 'list-render', list, visibilityConfidence(component, list.visibleWhen))],
      props: base.props,
      arrangement: base.arrangement,
      actions: [],
      assertions,
    });
  }
}

function addFormInteractionScenarios(
  component: ComponentModel,
  scenarios: TestScenarioModel[]
): void {
  const baseline = buildRequiredPropsAndArrangement(component.props);
  const rendered = (visibleWhen?: string) =>
    isRenderedWith(visibleWhen, component, baseline.props);

  const formControls = component.elements.filter(
    (el) =>
      (el.role === 'textbox' || el.role === 'combobox' || el.role === 'checkbox') &&
      rendered(el.visibleWhen)
  );
  const submitInteraction = component.interactions.find(
    (i) => i.event === 'onSubmit' && i.handlerProp && rendered(i.visibleWhen)
  );

  if (!submitInteraction?.handlerProp) return;

  const actions: UserActionModel[] = [];
  for (const control of formControls) {
    const queryTarget = control.labelText ?? control.placeholder;
    if (!queryTarget) continue;
    const queryBy = control.labelText ? 'label' : 'placeholder';

    if (control.role === 'textbox') {
      const sampleValue =
        control.inputType === 'email'
          ? 'user@example.com'
          : control.inputType === 'password'
            ? 'Secret123!'
            : `Test ${queryTarget}`;
      actions.push({
        kind: 'type',
        targetQuery: queryTarget,
        queryBy,
        value: sampleValue,
      });
    } else if (control.role === 'checkbox') {
      actions.push({
        kind: 'click',
        targetQuery: queryTarget,
        queryBy,
      });
    }
  }

  // The submit control must be visible and have an accessible name we can query
  const submitButton = findSubmitButton(component, rendered);
  const submitName = submitButton?.textContent ?? submitButton?.labelText;
  if (!submitButton || !submitName) return;
  actions.push({ kind: 'click', targetQuery: submitName, queryBy: 'role' });

  const overrides: Record<string, GeneratedPropValue> = {};
  if (submitButton?.disabledProp) {
    overrides[submitButton.disabledProp] = {
      name: submitButton.disabledProp,
      expression: 'false',
    };
  }
  const base = buildRequiredPropsAndArrangement(component.props, overrides);

  scenarios.push({
    title: `submits form and calls ${submitInteraction.handlerProp}`,
    evidence: [
      evidenceAt(component, 'form-submit', submitInteraction),
      evidenceAt(component, 'submit-button', submitButton, visibilityConfidence(component, submitButton.visibleWhen)),
    ],
    props: base.props,
    arrangement: base.arrangement,
    actions,
    assertions: [{ kind: 'called', target: submitInteraction.handlerProp }],
  });
}

function addButtonScenarios(
  component: ComponentModel,
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const buttons = component.elements.filter((el) => el.role === 'button');
  const clickInteractions = component.interactions.filter(
    (i) => i.event === 'onClick' && i.handlerProp
  );

  for (const interaction of clickInteractions) {
    const matchingButton =
      buttons.find((b) => b.textContent === interaction.elementText) ?? buttons[0];
    const buttonName =
      interaction.elementText ?? matchingButton?.textContent ?? matchingButton?.labelText;
    if (!interaction.handlerProp) continue;
    if (!buttonName) {
      skipped.push({
        title: `calls ${interaction.handlerProp} when clicked`,
        reason: 'the clicked element has no fixed text or label (none, or text that depends on a condition or value) to find it by.',
      });
      continue;
    }

    // Always pass the callback under test (optional callbacks would otherwise be omitted)
    const handlerMeta = component.props.find((p) => p.name === interaction.handlerProp);
    const overrides: Record<string, GeneratedPropValue> = {};
    if (handlerMeta?.kind === 'function') {
      overrides[handlerMeta.name] = buildDefaultPropValue(handlerMeta, 1);
    }
    const provided = buildRequiredPropsAndArrangement(component.props, overrides).props;
    if (!isRenderedWith(interaction.visibleWhen, component, provided)) {
      skipped.push({ title: `calls ${interaction.handlerProp} when clicked`, reason: hiddenReason(interaction.visibleWhen) });
      continue;
    }
    if (matchingButton?.disabledProp) {
      overrides[matchingButton.disabledProp] = {
        name: matchingButton.disabledProp,
        expression: 'false',
      };
    }
    const base = buildRequiredPropsAndArrangement(component.props, overrides);

    scenarios.push({
      title: `calls ${interaction.handlerProp} when clicked`,
      evidence: [evidenceAt(component, 'click-handler', interaction, visibilityConfidence(component, interaction.visibleWhen))],
      props: base.props,
      arrangement: base.arrangement,
      actions: [{ kind: 'click', targetQuery: buttonName, queryBy: 'role' }],
      assertions: [{ kind: 'called', target: interaction.handlerProp }],
    });
  }

  const baselineProps = buildRequiredPropsAndArrangement(component.props).props;
  for (const button of buttons) {
    if (!button.disabledProp) continue;
    const title = `disables button when ${button.disabledProp} is true`;
    if (!isRenderedWith(button.visibleWhen, component, baselineProps)) {
      skipped.push({ title, reason: hiddenReason(button.visibleWhen) });
      continue;
    }
    // `{loading ? 'Saving…' : 'Save'}` with `disabled={loading}`: while disabled the button
    // shows its busy text
    const textWhen = button.textWhen;
    const busy = textWhen && new RegExp(`\\b${button.disabledProp}\\b`).test(textWhen.condition);
    if (busy && (textWhen.condition.trim() !== button.disabledProp || !textWhen.text)) {
      skipped.push({
        title,
        reason: `the button's text changes with \`${textWhen.condition}\`, and what it shows while ${button.disabledProp} is true is not a fixed text.`,
      });
      continue;
    }
    const buttonName = busy ? textWhen.text : (button.textContent ?? button.labelText);
    if (!buttonName) {
      skipped.push({ title, reason: 'the button has no fixed text or label (none, or text that depends on a condition or value) to find it by.' });
      continue;
    }

    const base = buildRequiredPropsAndArrangement(component.props, {
      [button.disabledProp]: { name: button.disabledProp, expression: 'true' },
    });

    scenarios.push({
      title: `disables button when ${button.disabledProp} is true`,
      evidence: [evidenceAt(component, 'disabled-binding', button, visibilityConfidence(component, button.visibleWhen))],
      props: base.props,
      arrangement: base.arrangement,
      actions: [],
      assertions: [{ kind: 'disabled', target: buttonName }],
    });
  }
}

function addStateTransitionScenarios(
  component: ComponentModel,
  scenarios: TestScenarioModel[]
): void {
  if (component.state.length === 0) return;

  const baselineProps = buildRequiredPropsAndArrangement(component.props).props;
  const rendered = (visibleWhen?: string) =>
    isRenderedWith(visibleWhen, component, baselineProps);
  const statefulDisabledButton = component.elements.find(
    (el) => el.role === 'button' && el.disabledState && rendered(el.visibleWhen)
  );
  if (!statefulDisabledButton) return;

  const targetName =
    statefulDisabledButton.textContent ?? statefulDisabledButton.labelText;

  // 1. Prefer a button that explicitly has an onClick interaction
  const clickInteraction = component.interactions.find(
    (i) =>
      i.event === 'onClick' &&
      i.elementText &&
      i.elementText !== targetName &&
      rendered(i.visibleWhen)
  );

  // 2. Fallback to a non-submit button element
  const fallbackButton = component.elements.find(
    (el) =>
      el.role === 'button' &&
      el !== statefulDisabledButton &&
      !el.disabledState &&
      el.inputType !== 'submit' &&
      (el.textContent || el.labelText) &&
      rendered(el.visibleWhen)
  );

  const triggerName =
    clickInteraction?.elementText ??
    fallbackButton?.textContent ??
    fallbackButton?.labelText;

  const stateItem = component.state.find(
    (s) => s.name === statefulDisabledButton.disabledState
  );

  if (targetName && triggerName && stateItem?.inferredType === 'boolean') {
    const startsDisabled = stateItem.initialValueExpression === 'true';
    const base = buildRequiredPropsAndArrangement(component.props);

    scenarios.push({
      title: `toggles ${targetName} state when ${triggerName} is clicked`,
      evidence: [
        evidenceAt(component, 'state-disabled-binding', statefulDisabledButton),
        evidenceAt(component, 'use-state', stateItem),
      ],
      props: base.props,
      arrangement: base.arrangement,
      actions: [{ kind: 'click', targetQuery: triggerName, queryBy: 'role' }],
      assertions: [
        {
          kind: startsDisabled ? 'enabled' : 'disabled',
          target: targetName,
        },
      ],
    });
  }
}

export function addAsyncFlowScenarios(
  component: ComponentModel,
  moduleMocks: ModuleMockModel[],
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const flow = component.asyncFlows[0];
  if (!flow || moduleMocks.length === 0) return;

  const depName = flow.sourceDependency;
  if (!depName) return;

  const base = buildRequiredPropsAndArrangement(component.props);
  const triggerActions = buildAsyncTriggerActions(component, flow, base.props);
  if (!triggerActions) {
    // the triggering control cannot be reached deterministically
    skipped.push({
      title: `loading, success and error states of ${depName}`,
      reason: 'the control that starts the request cannot be found or is not on screen when the test renders.',
    });
    return;
  }

  // 1. Loading state
  if (flow.loadingText) {
    const loadingOverride: MockBehaviorOverride = {
      exportName: depName,
      behavior: 'pending',
    };
    scenarios.push({
      title: `shows loading state while ${depName} is pending`,
      evidence: [evidenceAt(component, 'async-flow-loading', flow)],
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [loadingOverride],
      actions: triggerActions,
      assertions: [{ kind: 'visible-text', target: flow.loadingText }],
    });
  }

  // 2. Success state
  const successOverride: MockBehaviorOverride = {
    exportName: depName,
    behavior: 'resolve',
    valueExpression: 'undefined',
  };
  const successAssertions: AssertionModel[] = [{ kind: 'called', target: depName }];
  if (flow.successPropOrState) {
    successAssertions.push({
      kind: 'async-visible-text',
      target: flow.successPropOrState,
    });
  }

  scenarios.push({
    title: `calls ${depName} and completes async flow`,
    evidence: [evidenceAt(component, 'async-flow', flow)],
    props: base.props,
    arrangement: base.arrangement,
    mockOverrides: [successOverride],
    actions: triggerActions,
    assertions: successAssertions,
  });

  // 3. Error state
  if (flow.errorText) {
    const errorOverride: MockBehaviorOverride = {
      exportName: depName,
      behavior: 'reject',
      valueExpression: 'new Error("Request failed")',
    };
    scenarios.push({
      title: `shows error message when ${depName} fails`,
      evidence: [evidenceAt(component, 'async-flow-error', flow)],
      props: base.props,
      arrangement: base.arrangement,
      mockOverrides: [errorOverride],
      actions: triggerActions,
      assertions: [{ kind: 'async-visible-text', target: flow.errorText }],
    });
  }
}

/**
 * Actions that start an async flow: the control whose handler is the flow's handler.
 * Returns undefined when that control is not rendered by default, has no accessible name,
 * or starts disabled through local state.
 */
function buildAsyncTriggerActions(
  component: ComponentModel,
  flow: AsyncFlowModel,
  providedProps: GeneratedPropValue[]
): UserActionModel[] | undefined {
  if (flow.trigger === 'mount') return [];

  const rendered = (visibleWhen?: string) => isRenderedWith(visibleWhen, component, providedProps);
  const interaction = component.interactions.find(
    (i) =>
      flow.handlerName !== undefined &&
      i.handlerName === flow.handlerName &&
      (i.event === 'onClick' || i.event === 'onSubmit')
  );
  if (!interaction || !rendered(interaction.visibleWhen)) return undefined;

  const actions: UserActionModel[] = [];
  let button: ElementModel | undefined;

  if (interaction.event === 'onSubmit') {
    for (const control of component.elements) {
      if (control.role !== 'textbox' || !rendered(control.visibleWhen)) continue;
      const queryTarget = control.labelText ?? control.placeholder;
      if (!queryTarget) continue;
      actions.push({
        kind: 'type',
        targetQuery: queryTarget,
        queryBy: control.labelText ? 'label' : 'placeholder',
        value: control.inputType === 'email' ? 'user@example.com' : `Test ${queryTarget}`,
      });
    }
    button = findSubmitButton(component, rendered);
  } else {
    button = component.elements.find(
      (el) =>
        el.role === 'button' && el.textContent === interaction.elementText && rendered(el.visibleWhen)
    );
  }

  const buttonName = button?.textContent ?? button?.labelText;
  if (!button || !buttonName) return undefined;
  if (button.disabledState && startsTrue(component, button.disabledState)) return undefined;

  actions.push({ kind: 'click', targetQuery: buttonName, queryBy: 'role' });
  return actions;
}

/** A submit-type button, or the only rendered button of the component. */
function findSubmitButton(
  component: ComponentModel,
  rendered: (visibleWhen?: string) => boolean
): ElementModel | undefined {
  const buttons = component.elements.filter(
    (el) => el.role === 'button' && rendered(el.visibleWhen)
  );
  return (
    buttons.find((b) => b.inputType === 'submit') ?? (buttons.length === 1 ? buttons[0] : undefined)
  );
}

function startsTrue(component: ComponentModel, stateName: string): boolean {
  return component.state.find((st) => st.name === stateName)?.initialValueExpression === 'true';
}

/**
 * Whether an element rendered under `visibleWhen` is on screen for the given props.
 * Unconditional elements always are; elements behind a bare prop condition are when that
 * prop is passed a truthy value; anything depending on state, hooks or lists is not assumed.
 */
export function isRenderedWith(
  visibleWhen: string | undefined,
  component: ComponentModel,
  providedProps: GeneratedPropValue[]
): boolean {
  return isVisible(visibleWhen, component, providedProps);
}

export function buildRequiredPropsAndArrangement(
  allProps: PropModel[],
  overrides: Record<string, GeneratedPropValue> = {},
  omitNames?: Set<string>
): { props: GeneratedPropValue[]; arrangement: SetupModel[] } {
  const generatedProps: GeneratedPropValue[] = [];
  const arrangement: SetupModel[] = [];
  const seen = new Set<string>();

  for (const prop of allProps) {
    if (omitNames?.has(prop.name)) continue;

    const overrideVal = overrides[prop.name];
    if (overrideVal) {
      generatedProps.push(overrideVal);
      seen.add(prop.name);
      if (overrideVal.isMockFn) {
        arrangement.push({ statement: `const ${overrideVal.expression} = vi.fn();` });
      }
      continue;
    }

    if (prop.required) {
      const val = buildDefaultPropValue(prop, 1);
      generatedProps.push(val);
      seen.add(prop.name);
      if (val.isMockFn) {
        arrangement.push({ statement: `const ${val.expression} = vi.fn();` });
      }
    }
  }

  for (const [name, val] of Object.entries(overrides)) {
    if (seen.has(name) || omitNames?.has(name)) continue;
    generatedProps.push(val);
    if (val.isMockFn) {
      arrangement.push({ statement: `const ${val.expression} = vi.fn();` });
    }
  }

  return { props: generatedProps, arrangement };
}

function buildDefaultPropValue(prop: PropModel, index: number): GeneratedPropValue {
  if (prop.kind === 'function') {
    return {
      name: prop.name,
      expression: prop.name,
      isMockFn: true,
    };
  }

  switch (prop.kind) {
    case 'primitive':
      if (prop.type === 'number') {
        return { name: prop.name, expression: String(index) };
      }
      if (prop.type === 'boolean') {
        return { name: prop.name, expression: 'true' };
      }
      return { name: prop.name, expression: JSON.stringify(`Test ${prop.name}`) };

    case 'union':
      return {
        name: prop.name,
        expression:
          prop.unionLiterals && prop.unionLiterals.length > 0
            ? JSON.stringify(prop.unionLiterals[0])
            : JSON.stringify(`Test ${prop.name}`),
      };

    case 'object':
      return {
        name: prop.name,
        expression: buildObjectLiteralExpression(prop.name, prop.fields, index),
      };

    case 'array':
      if (prop.fields && prop.fields.length > 0) {
        const item1 = buildObjectLiteralExpression(prop.name, prop.fields, 1);
        const item2 = buildObjectLiteralExpression(prop.name, prop.fields, 2);
        return { name: prop.name, expression: `[${item1}, ${item2}]` };
      }
      // Items of a type the analysis cannot see (`AntColumnType<T>[]`, `T[]`): an empty list
      // is always type-correct, a list of strings is not
      if (!arrayItemsAreText(prop)) return { name: prop.name, expression: prop.sample ?? '[]' };
      return {
        name: prop.name,
        expression: `[${JSON.stringify(`Test ${prop.name} 1`)}, ${JSON.stringify(`Test ${prop.name} 2`)}]`,
      };

    default: {
      // A real form from the test's FormHost replaces this placeholder (see formHostWrapper)
      if (formPropKind(prop.type)) return { name: prop.name, expression: 'undefined as any' };
      // Components passed as props (`icon: LucideIcon`) render nothing
      if (COMPONENT_TYPE.test(prop.type)) return { name: prop.name, expression: '() => null' };
      if (REF_TYPE.test(prop.type)) return { name: prop.name, expression: '{ current: null }' };
      // An element prop gets an element, not a string
      if (/^(?:React\.)?ReactElement\b|^JSX\.Element$/.test(prop.type)) {
        return { name: prop.name, expression: `<span>Test ${prop.name}</span>` };
      }
      if (prop.sample) return { name: prop.name, expression: prop.sample };
      // Advanced never gets here for a prop it has no value for (`noValue`): required ones are
      // refused and scenarios needing an optional one are skipped. Intermediate refuses the type.
      return { name: prop.name, expression: JSON.stringify(`Test ${prop.name}`) };
    }
  }
}

const COMPONENT_TYPE =
  /^(?:React\.)?(?:ComponentType|FC|FunctionComponent|ElementType|ComponentClass|ExoticComponent|ForwardRefExoticComponent|JSXElementConstructor)\b|^(?:LucideIcon|IconType|Icon|TablerIcon|PhosphorIcon)$/;
const REF_TYPE = /^(?:React\.)?(?:RefObject|MutableRefObject|Ref|RefCallback)\b/;

/** `form: UseFormReturn<…>` / `control: Control<…>` (react-hook-form): only a real form works. */
/** `string[]`, `ReactNode[]`, `Array<string>`: items a sample string can stand in for. */
export function arrayItemsAreText(prop: PropModel): boolean {
  const element = prop.type.replace(/^Array<(.*)>$/s, '$1').replace(/\[\]$/, '').replace(/^\((.*)\)$/s, '$1').trim();
  return /^(?:string|(?:React\.)?ReactNode|(?:React\.)?ReactElement|JSX\.Element)$/.test(element) || prop.type === 'unknown';
}

function formPropKind(type: string): 'form' | 'control' | undefined {
  if (/^UseFormReturn\b/.test(type)) return 'form';
  if (/^Control\b/.test(type)) return 'control';
  return undefined;
}

/**
 * Props that need a real react-hook-form instance get one from a small host component
 * that calls useForm() and passes it in. Returns the wrapper, or undefined if none is needed.
 */
export function formHostWrapper(props: PropModel[]): TestWrapperModel | undefined {
  const formProps: Record<string, 'form' | 'control'> = {};
  for (const prop of props) {
    const kind = formPropKind(prop.type);
    if (kind) formProps[prop.name] = kind;
  }
  return Object.keys(formProps).length > 0 ? { kind: 'form-provider', formProps } : undefined;
}

function buildObjectLiteralExpression(
  propName: string,
  fields: PropShapeField[] | undefined,
  index: number
): string {
  if (!fields || fields.length === 0) {
    return `{ id: ${JSON.stringify(String(index))}, name: ${JSON.stringify(`Test ${propName} ${index}`)} }`;
  }

  const entries = fields
    .filter((f) => f.required)
    .map((field) => {
      if (field.name === 'id') {
        return `id: ${field.type === 'number' ? index : JSON.stringify(String(index))}`;
      }
      if (field.type === 'number') return `${field.name}: ${index}`;
      if (field.type === 'boolean') return `${field.name}: true`;
      const suffix = index > 1 ? ` ${index}` : '';
      return `${field.name}: ${JSON.stringify(`Test ${field.name}${suffix}`)}`;
    });

  return `{ ${entries.join(', ')} }`;
}

function getExpectedDisplayTextForProp(prop: PropModel, index: number): string | undefined {
  if (prop.kind === 'primitive') {
    if (prop.type === 'number') return String(index);
    if (prop.type === 'string') return `Test ${prop.name}`;
  }
  if (prop.kind === 'union' && prop.unionLiterals?.[0]) {
    return prop.unionLiterals[0];
  }
  return undefined;
}

function getExpectedFieldDisplayText(field: PropShapeField, index: number): string {
  if (field.name === 'id') return String(index);
  if (field.type === 'number') return String(index);
  const suffix = index > 1 ? ` ${index}` : '';
  return `Test ${field.name}${suffix}`;
}