import type { ComponentModel, HookBindingModel, NavigationModel } from '../model/component-model.js';
import type { AssertionModel, ScenarioEvidence, SkippedScenarioModel, TestScenarioModel, UserActionModel } from '../model/test-model.js';
import { evidenceAt, fixtureConfidence } from './evidence.js';

type ScenarioExtra = Partial<TestScenarioModel> & { evidence: ScenarioEvidence[] };
import { emptyVariant, envValue, fixtureCode } from '../analyzer/core/fixture-value.js';
import { buildRequiredPropsAndArrangement } from './intermediate-scenarios.js';
import { buildSubmitActions } from './shared.js';
import {
  dataAssertions,
  decide,
  isVisible,
  mutationResult,
  propsEnv,
  queryResult,
  withHookResult,
  type DataAssertion,
  type RenderEnv,
} from './visibility.js';

/**
 * Advanced unit scenarios that need data (supported-scope §6): success and empty states of
 * queries, the result of a mutation, navigation after an event or a successful mutation,
 * and requests that wait for another request's data. Data comes from fixtures (TypeScript
 * types or ruckus.json "fixtures"); without one the scenario is skipped with the reason.
 */

const FIXTURE_HINT = (name: string) => `Declare one in ruckus.json "fixtures" under "${name}".`;

/** The ruckus.json "fixtures" key that feeds a hook's data: its request function when the data is unchanged. */
function fixtureKey(b: HookBindingModel): string {
  const refs = b.integration?.networkBoundaries ?? [];
  return b.integration?.passthrough && refs.length === 1 ? refs[0]!.exportName : b.hookName;
}

export function queryReturn(data: string, state: 'success' | 'loading' = 'success'): string {
  return state === 'loading'
    ? '{ data: undefined, isLoading: true, isError: false, error: null, refetch: vi.fn() } as any'
    : `{ data: ${data}, isLoading: false, isError: false, error: null, refetch: vi.fn() } as any`;
}

function toAssertion(a: DataAssertion): AssertionModel {
  if (a.kind === 'heading') return { kind: 'visible-heading', target: a.target };
  if (a.kind === 'text') return { kind: 'visible-text', target: a.target };
  return { kind: 'some-text', target: a.target };
}

export function addUnitDataScenarios(
  view: ComponentModel,
  bindings: HookBindingModel[],
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const base = buildRequiredPropsAndArrangement(view.props);
  const env: RenderEnv = view.renderEnv ?? {};
  const scenario = (title: string, extra: ScenarioExtra): TestScenarioModel => ({
    title,
    evidence: extra.evidence,
    props: base.props,
    arrangement: [...base.arrangement, ...(extra.arrangement ?? [])],
    actions: extra.actions ?? [],
    assertions: extra.assertions ?? [],
    mockOverrides: extra.mockOverrides,
  });

  for (const q of bindings.filter((b) => b.kind === 'query')) {
    const fx = q.dataFixture;
    if (!fx || fx.value === undefined) {
      skipped.push({
        title: `${q.hookName} success state`,
        reason: `needs a data fixture: ${fx?.unavailable ?? 'none was found.'} ${FIXTURE_HINT(fixtureKey(q))}`,
      });
      continue;
    }
    const loading = withHookResult(env, q, queryResult('loading'));
    const success = withHookResult(env, q, queryResult('success', envValue(fx.value)));

    // Success: what appears once the data is there
    const shown = dataAssertions(view, base.props, success, loading);
    if (shown.length > 0) {
      scenarios.push(
        scenario(`renders the data ${q.hookName} returns`, {
          evidence: [evidenceAt(view, 'query-hook-data', q, fixtureConfidence(fx))],
          mockOverrides: [{ exportName: q.hookName, behavior: 'return', valueExpression: queryReturn(fixtureCode(fx.value)) }],
          assertions: shown.map(toAssertion),
        })
      );
    } else {
      skipped.push({
        title: `${q.hookName} success state`,
        reason: 'nothing this component renders depends on the data (it may only pass it to child components).',
      });
    }

    // Empty: what appears only when the list is empty
    const empty = emptyVariant(fx.value);
    if (empty !== undefined) {
      const emptyEnv = withHookResult(env, q, queryResult('success', envValue(empty)));
      const emptyOnly = dataAssertions(view, base.props, emptyEnv, success, { boundValues: false });
      if (emptyOnly.length > 0) {
        scenarios.push(
          scenario(`renders the empty state when ${q.hookName} returns no items`, {
            evidence: [evidenceAt(view, 'query-hook-empty', q, fixtureConfidence(fx))],
            mockOverrides: [{ exportName: q.hookName, behavior: 'return', valueExpression: queryReturn(fixtureCode(empty)) }],
            assertions: emptyOnly.map(toAssertion),
          })
        );
      }
    }

    addDependentScenarios(q, bindings, env, view, base.props, scenarios, scenario);
  }

  // Mutation result shown on screen: {mutation.isSuccess && <p>Saved</p>}
  for (const m of bindings.filter((b) => b.kind === 'mutation')) {
    const fx = m.dataFixture;
    const idle = withHookResult(env, m, mutationResult('idle'));
    const done = withHookResult(env, m, mutationResult('success', fx?.value !== undefined ? envValue(fx.value) : undefined));
    const shown = dataAssertions(view, base.props, done, idle, { boundValues: fx?.value !== undefined });
    if (shown.length === 0) continue;
    const data = fx?.value !== undefined ? fixtureCode(fx.value) : 'undefined';
    scenarios.push(
      scenario(`shows the result when ${m.hookName} succeeds`, {
        evidence: [evidenceAt(view, 'mutation-hook-result', m, fx?.value !== undefined ? fixtureConfidence(fx) : 'high')],
        mockOverrides: [
          {
            exportName: m.hookName,
            behavior: 'return',
            valueExpression: `{ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null, isSuccess: true, status: 'success', data: ${data} } as any`,
          },
        ],
        assertions: shown.map(toAssertion),
      })
    );
  }

  for (const nav of view.navigations ?? []) {
    addUnitNavigationScenario(nav, view, env, base.props, scenarios, skipped, scenario);
  }
}

/** useTwoFactorQuery({ enabled: !!profile }): enabled only once useAuthProfile has data. */
function addDependentScenarios(
  dependency: HookBindingModel,
  bindings: HookBindingModel[],
  env: RenderEnv,
  view: ComponentModel,
  props: ReturnType<typeof buildRequiredPropsAndArrangement>['props'],
  scenarios: TestScenarioModel[],
  scenario: (title: string, extra: ScenarioExtra) => TestScenarioModel
): void {
  const locals = [dependency.assignedVar, ...(dependency.destructuredProps ?? [])].filter(Boolean) as string[];
  const fx = dependency.dataFixture;
  if (!fx || fx.value === undefined) return;
  for (const dependent of bindings) {
    const expr = dependent.enabledExpression;
    if (dependent === dependency || dependent.kind !== 'query' || !expr) continue;
    if (!locals.some((l) => new RegExp(`\\b${l}\\b`).test(expr))) continue;
    if (dependent.source === '@tanstack/react-query') continue; // several useQuery calls share one mock
    const p = propsEnv(view, props);
    const whileLoading = decide(expr, { ...withHookResult(env, dependency, queryResult('loading')), ...p });
    const withData = decide(expr, { ...withHookResult(env, dependency, queryResult('success', envValue(fx.value))), ...p });
    if (whileLoading !== false || withData !== true) continue;

    scenarios.push(
      scenario(`does not enable ${dependent.hookName} while ${dependency.hookName} is loading`, {
        evidence: [evidenceAt(view, 'dependent-query', dependent), evidenceAt(view, 'query-hook', dependency)],
        mockOverrides: [{ exportName: dependency.hookName, behavior: 'return', valueExpression: queryReturn('', 'loading') }],
        assertions: [
          { kind: 'last-called-with', target: dependent.hookName, expectedArgs: ['expect.objectContaining({ enabled: false })'] },
        ],
      }),
      scenario(`enables ${dependent.hookName} once ${dependency.hookName} has data`, {
        evidence: [evidenceAt(view, 'dependent-query', dependent), evidenceAt(view, 'query-hook-data', dependency, fixtureConfidence(fx))],
        mockOverrides: [{ exportName: dependency.hookName, behavior: 'return', valueExpression: queryReturn(fixtureCode(fx.value)) }],
        assertions: [
          { kind: 'last-called-with', target: dependent.hookName, expectedArgs: ['expect.objectContaining({ enabled: true })'] },
        ],
      })
    );
  }
}

/** The form submit or button click that starts a navigation, if it is on screen. */
export function startActions(
  nav: NavigationModel,
  view: ComponentModel,
  props: ReturnType<typeof buildRequiredPropsAndArrangement>['props']
): UserActionModel[] | string {
  const onScreen = (el: ComponentModel['elements'][number]) => isVisible(el.visibleWhen, view, props);
  if (nav.start?.event === 'onSubmit') {
    return buildSubmitActions(view.elements, onScreen) ?? 'the form has no labelled inputs and submit button on screen to fill in.';
  }
  if (nav.start?.event === 'onClick') {
    const text = nav.start.buttonText;
    const button = view.elements.find((el) => el.role === 'button' && el.textContent === text);
    if (!button || !onScreen(button)) return `the "${text}" button is not on screen in the default state.`;
    return [{ kind: 'click', targetQuery: text, queryBy: 'role' }];
  }
  return 'nothing on screen starts it.';
}

export function navigationTitle(nav: NavigationModel): string {
  const where = nav.targetPath ?? nav.callText;
  if (nav.afterMutation) return `navigates to ${where} after ${nav.afterMutation.hookName} succeeds`;
  if (nav.start?.event === 'onClick') return `navigates to ${where} when "${nav.start.buttonText}" is clicked`;
  if (nav.start?.event === 'onSubmit') return `navigates to ${where} when the form is submitted`;
  return `navigates to ${where} (${nav.callText})`;
}

function addUnitNavigationScenario(
  nav: NavigationModel,
  view: ComponentModel,
  env: RenderEnv,
  props: ReturnType<typeof buildRequiredPropsAndArrangement>['props'],
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[],
  scenario: (title: string, extra: ScenarioExtra) => TestScenarioModel
): void {
  const title = navigationTitle(nav);
  const skip = (reason: string): void => {
    skipped.push({ title, reason });
  };
  if (nav.unsupported) return skip(`${nav.callText} is not generated: ${nav.unsupported}`);

  const scope = { ...env, ...propsEnv(view, props) };
  const blocked = nav.conditions.find((c) => decide(c, scope) !== true);
  if (blocked) return skip(`it only runs when \`${blocked}\`, which the default mocks do not make true.`);

  const actions = startActions(nav, view, props);
  if (typeof actions === 'string') return skip(actions);

  const overrides: TestScenarioModel['mockOverrides'] = [
    { exportName: nav.routerHook, behavior: 'return', valueExpression: 'mockNavigate' },
  ];
  const after = nav.afterMutation;
  if (after) {
    if (!after.data || after.data.value === undefined) {
      return skip(`needs the data ${after.hookName} returns: ${after.data?.unavailable ?? 'no fixture.'}`);
    }
    const data = fixtureCode(after.data.value);
    overrides.push({
      exportName: after.hookName,
      behavior: 'return',
      valueExpression: `{ mutate: vi.fn((variables: any, options: any) => options?.onSuccess?.(${data}, variables, undefined)), mutateAsync: vi.fn().mockResolvedValue(${data}), reset: vi.fn(), isPending: false, isError: false, error: null } as any`,
    });
  }

  scenarios.push(
    scenario(title, {
      evidence: [evidenceAt(view, 'navigation', nav, after ? fixtureConfidence(after.data) : 'high')],
      arrangement: [{ statement: 'const mockNavigate = vi.fn();' }],
      mockOverrides: overrides,
      actions,
      assertions: [{ kind: 'async-called-with', target: 'mockNavigate', expectedArgs: nav.expectedArgs }],
    })
  );
}
