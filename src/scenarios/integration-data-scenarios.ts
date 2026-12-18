import type { ComponentModel, HookBindingModel, NavigationModel } from '../model/component-model.js';
import type {
  AssertionModel,
  GeneratedPropValue,
  ImportModel,
  MockBehaviorOverride,
  SkippedScenarioModel,
  TestScenarioModel,
  TestWrapperModel,
  UserActionModel,
  ScenarioEvidence,
} from '../model/test-model.js';
import { evidenceAt, fixtureConfidence } from './evidence.js';
import { emptyVariant, envValue, fixtureCode } from '../analyzer/core/fixture-value.js';
import { OPAQUE, UNKNOWN } from '../analyzer/core/literal-value.js';
import { navigationTitle, startActions } from './unit-data-scenarios.js';
import {
  dataAssertions,
  decide,
  mutationResult,
  propsEnv,
  queryResult,
  withHookResult,
  type DataAssertion,
  type RenderEnv,
} from './visibility.js';

/**
 * Advanced integration scenarios that need response data: a query's request resolves and
 * its data appears, an empty list shows the empty state, a request is retried until data
 * appears, a mutation's success is shown, the real router navigates, and a request waits
 * for another request's data. Requests resolve with fixtures (TypeScript types or
 * ruckus.json "fixtures"); without one the scenario is skipped with the reason.
 */

export type ScenarioFactory = (
  title: string,
  overrides: MockBehaviorOverride[],
  actions: UserActionModel[],
  assertions: TestScenarioModel['assertions'],
  evidence: ScenarioEvidence[]
) => TestScenarioModel;

export interface IntegrationDataContext {
  /** Component whose env is the mount state: requests pending, mutations idle, stores initial. */
  view: ComponentModel;
  props: GeneratedPropValue[];
  scenarios: TestScenarioModel[];
  skipped: SkippedScenarioModel[];
  scenario: ScenarioFactory;
  pendingMountRequests: (except?: string[]) => MockBehaviorOverride[];
}

const FIXTURE_HINT = (name: string) => `Declare one in ruckus.json "fixtures" under "${name}".`;

function toAsync(a: DataAssertion): AssertionModel {
  if (a.kind === 'heading') return { kind: 'async-visible-heading', target: a.target };
  if (a.kind === 'text') return { kind: 'async-visible-text', target: a.target };
  return { kind: 'async-some-text', target: a.target };
}

/** What the component sees as `data` once the request resolved with `response`. */
function seenData(binding: HookBindingModel, response: unknown): unknown {
  if (binding.integration?.passthrough) return envValue(response);
  return binding.dataFixture?.nonNullable ? OPAQUE : UNKNOWN;
}

export interface QuerySuccess {
  resolve: MockBehaviorOverride;
  assertion: AssertionModel;
  evidence: ScenarioEvidence;
}

/** Success and empty states of a query whose single request resolves with a fixture. */
export function addQueryDataScenarios(ctx: IntegrationDataContext, binding: HookBindingModel): QuerySuccess | undefined {
  const refs = binding.integration?.networkBoundaries ?? [];
  const title = `${binding.hookName} success state`;
  if (refs.length !== 1) {
    ctx.skipped.push({ title, reason: `"${binding.hookName}" calls ${refs.length} request functions; only single-request queries are resolved.` });
    return undefined;
  }
  const ref = refs[0]!;
  const response = ref.response;
  if (!response || response.value === undefined) {
    ctx.skipped.push({
      title,
      reason: `needs a response fixture: ${response?.unavailable ?? 'none was found.'} ${FIXTURE_HINT(ref.exportName)}`,
    });
    return undefined;
  }

  const env: RenderEnv = ctx.view.renderEnv ?? {};
  const passthrough = Boolean(binding.integration?.passthrough);
  const success = withHookResult(env, binding, queryResult('success', seenData(binding, response.value)), true);
  const shown = dataAssertions(ctx.view, ctx.props, success, env, { boundValues: passthrough });
  const others = ctx.pendingMountRequests([ref.exportName]);
  const resolve: MockBehaviorOverride = { exportName: ref.exportName, behavior: 'resolve', valueExpression: fixtureCode(response.value) };
  const dataEvidence = evidenceAt(ctx.view, 'query-request-data', binding, fixtureConfidence(response));

  if (shown.length === 0) {
    ctx.skipped.push({
      title,
      reason: passthrough
        ? 'nothing this component renders depends on the data (it may only pass it to child components).'
        : `the data passes through ${binding.integration?.transformedBy ?? 'a transform'}, and nothing that appears with it can be predicted from the response alone.`,
    });
    return undefined;
  }
  ctx.scenarios.push(
    ctx.scenario(`shows the data once ${ref.exportName} resolves`, [...others, resolve], [], shown.map(toAsync), [dataEvidence])
  );

  // Empty state: only when the component receives the response unchanged
  const empty = emptyVariant(response.value);
  if (empty !== undefined && passthrough) {
    const emptyEnv = withHookResult(env, binding, queryResult('success', envValue(empty)), true);
    const emptyOnly = dataAssertions(ctx.view, ctx.props, emptyEnv, success, { boundValues: false });
    if (emptyOnly.length > 0) {
      ctx.scenarios.push(
        ctx.scenario(
          `shows the empty state when ${ref.exportName} returns no items`,
          [...others, { exportName: ref.exportName, behavior: 'resolve', valueExpression: fixtureCode(empty) }],
          [],
          emptyOnly.map(toAsync),
          [evidenceAt(ctx.view, 'query-request-empty', binding, fixtureConfidence(response))]
        )
      );
    }
  }
  return { resolve, assertion: toAsync(shown[0]!), evidence: dataEvidence };
}

/** A mutation's success shown on screen after the form is submitted. */
export function addMutationDataScenario(
  ctx: IntegrationDataContext,
  binding: HookBindingModel,
  actions: UserActionModel[]
): void {
  // the request the submit sends (a hook may also load something with useQuery)
  const refs = (binding.integration?.networkBoundaries ?? []).filter((r) => r.trigger !== 'mount');
  const title = `${binding.hookName} success state`;
  const ref = refs[0];
  if (!ref || refs.length !== 1) return;
  const response = ref.response;
  const env: RenderEnv = ctx.view.renderEnv ?? {};
  const value = response?.value;
  const done = withHookResult(env, binding, mutationResult('success', value !== undefined ? seenData(binding, value) : UNKNOWN), true);
  const shown = dataAssertions(ctx.view, ctx.props, done, env, {
    boundValues: value !== undefined && Boolean(binding.integration?.passthrough),
  });
  const navigates = (ctx.view.navigations ?? []).some((n) => n.afterMutation?.hookName === binding.hookName);
  if (shown.length === 0) {
    if (!navigates) {
      // `{isSuccess ? <SentLinkMessage/> : <form/>}`: the screen does change, but not to text
      // ruckus can name
      const fields = [binding.assignedVar, ...(binding.destructuredProps ?? [])].filter((f): f is string => Boolean(f));
      const drives = fields.find((f) =>
        ctx.view.elements.some((el) => el.visibleWhen && new RegExp(`\\b${f}\\b`).test(el.visibleWhen))
      );
      ctx.skipped.push({
        title,
        reason: drives
          ? `what it shows when it succeeds (through "${drives}") has no fixed text to check, such as a child component or text built at runtime.`
          : 'nothing on screen changes when it succeeds.',
      });
    }
    return;
  }
  if (value === undefined) {
    ctx.skipped.push({ title, reason: `needs a response fixture: ${response?.unavailable ?? 'none was found.'} ${FIXTURE_HINT(ref.exportName)}` });
    return;
  }
  ctx.scenarios.push(
    ctx.scenario(
      `shows the result when ${ref.exportName} succeeds`,
      [...ctx.pendingMountRequests([ref.exportName]), { exportName: ref.exportName, behavior: 'resolve', valueExpression: fixtureCode(value) }],
      actions,
      shown.map(toAsync),
      [evidenceAt(ctx.view, 'mutation-request-result', binding, fixtureConfidence(response))]
    )
  );
}

/**
 * Navigation with the real router: the router's location is read after the event (TanStack
 * Router: router.state.location; React Router: a probe route that prints the pathname).
 */
export function addNavigationScenarios(
  ctx: IntegrationDataContext,
  bindings: HookBindingModel[],
  router: TestWrapperModel | undefined,
  routerPackage: string | undefined,
  imports: ImportModel[]
): void {
  const navs = ctx.view.navigations ?? [];
  let observed = false;
  for (const nav of navs) {
    const title = navigationTitle(nav);
    const skip = (reason: string): void => {
      ctx.skipped.push({ title, reason });
    };
    if (nav.unsupported) {
      skip(`${nav.callText} is not generated: ${nav.unsupported}`);
      continue;
    }
    if (!router) {
      skip('no router is rendered.');
      continue;
    }
    if (!nav.targetPath) {
      skip(`the target of ${nav.callText} is not a fixed pathname.`);
      continue;
    }
    const scope = { ...(ctx.view.renderEnv ?? {}), ...propsEnv(ctx.view, ctx.props) };
    const blocked = nav.conditions.find((c) => decide(c, scope) !== true);
    if (blocked) {
      skip(`it only runs when \`${blocked}\`, which is not true on mount.`);
      continue;
    }
    const actions = startActions(nav, ctx.view, ctx.props);
    if (typeof actions === 'string') {
      skip(actions);
      continue;
    }

    let overrides = ctx.pendingMountRequests();
    const after = nav.afterMutation;
    if (after) {
      const binding = bindings.find((b) => b.hookName === after.hookName);
      const ref = binding?.integration?.networkBoundaries[0];
      if (!ref || !after.response || after.response.value === undefined) {
        skip(`needs a response that leads to it: ${after.response?.unavailable ?? 'no fixture.'}`);
        continue;
      }
      overrides = [
        ...ctx.pendingMountRequests([ref.exportName]),
        { exportName: ref.exportName, behavior: 'resolve', valueExpression: fixtureCode(after.response.value) },
      ];
    }

    const tanstack = router.kind === 'tanstack-router';
    const s = ctx.scenario(title, overrides, actions, [
      { kind: tanstack ? 'router-path' : 'location-path', target: nav.targetPath },
    ], [evidenceAt(ctx.view, 'navigation', nav, nav.afterMutation ? fixtureConfidence(nav.afterMutation.response) : 'high')]);
    if (tanstack) s.renderResult = ['router'];
    ctx.scenarios.push(s);
    observed = true;
  }

  if (observed && router) {
    router.observeLocation = true;
    // The component cannot sit at a path it navigates to, or the move would not be visible
    if (navs.some((n) => n.targetPath === (router.componentPath ?? '/'))) {
      router.componentPath = '/__component__';
      router.initialEntries = ['/__component__']; // start on the component, not on the target
    }
    if (router.kind === 'memory-router' && routerPackage) {
      imports.push({ from: routerPackage, named: ['Routes', 'Route', 'useLocation'] });
    }
  }
}

/** A query enabled by another query's data (`enabled: !!profile`) waits for that request. */
export function addDependentRequestScenarios(ctx: IntegrationDataContext, bindings: HookBindingModel[]): void {
  const env: RenderEnv = ctx.view.renderEnv ?? {};
  const p = propsEnv(ctx.view, ctx.props);
  for (const dependent of bindings) {
    const expr = dependent.enabledExpression;
    const dependentRef = dependent.integration?.networkBoundaries[0];
    if (dependent.kind !== 'query' || !expr || !dependentRef) continue;
    for (const dependency of bindings) {
      if (dependency === dependent || dependency.kind !== 'query') continue;
      const locals = [dependency.assignedVar, ...(dependency.destructuredProps ?? [])].filter(Boolean) as string[];
      if (!locals.some((l) => new RegExp(`\\b${l}\\b`).test(expr))) continue;
      const ref = dependency.integration?.networkBoundaries[0];
      const response = ref?.response;
      if (!ref || dependency.integration?.networkBoundaries.length !== 1) continue;
      const title = `requests ${dependentRef.exportName} after ${ref.exportName} resolves`;
      if (!response || response.value === undefined) {
        ctx.skipped.push({ title, reason: `needs a response fixture: ${response?.unavailable ?? 'none was found.'} ${FIXTURE_HINT(ref.exportName)}` });
        continue;
      }
      const pending = decide(expr, { ...env, ...p });
      const resolved = decide(expr, {
        ...withHookResult(env, dependency, queryResult('success', seenData(dependency, response.value)), true),
        ...p,
      });
      if (pending !== false || resolved !== true) continue;

      ctx.scenarios.push(
        ctx.scenario(`does not request ${dependentRef.exportName} while ${ref.exportName} is pending`, ctx.pendingMountRequests(), [], [
          { kind: 'not-called', target: dependentRef.exportName },
        ], [evidenceAt(ctx.view, 'dependent-query', dependent), evidenceAt(ctx.view, 'query-hook', dependency)]),
        ctx.scenario(
          title,
          [
            ...ctx.pendingMountRequests([ref.exportName]),
            { exportName: ref.exportName, behavior: 'resolve', valueExpression: fixtureCode(response.value) },
          ],
          [],
          [{ kind: 'async-called-times', target: dependentRef.exportName, count: 1 }],
          [evidenceAt(ctx.view, 'dependent-query', dependent), evidenceAt(ctx.view, 'query-request-data', dependency, fixtureConfidence(response))]
        )
      );
    }
  }
}

export function navigationsOf(component: ComponentModel): NavigationModel[] {
  return component.navigations ?? [];
}
