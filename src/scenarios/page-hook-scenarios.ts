import type { ComponentModel, HookBindingModel } from '../model/component-model.js';
import { evidenceAt, visibilityConfidence } from './evidence.js';
import type { Diagnostic } from '../model/diagnostic.js';
import type { SkippedScenarioModel, TestScenarioModel } from '../model/test-model.js';
import { FixtureExpr, fixtureCode } from '../analyzer/core/fixture-value.js';
import { buildRequiredPropsAndArrangement, hiddenReason, isRenderedWith } from './intermediate-scenarios.js';
import { unitHookEnv } from './visibility.js';
import type { RenderEnv } from './visibility.js';

/**
 * Unit tests of components that get their values from page hooks (`useExpiredLink()`):
 * the hook is mocked with a resting value built from its return type, visibility is
 * evaluated against that value, and a button wired to one of its functions is clicked.
 */

/** The default return of a page hook's mock; `undefined` when the component ignores it. */
export function pageHookDefault(binding: HookBindingModel): string | undefined {
  const value = binding.resultFixture?.value;
  return value === undefined ? undefined : fixtureCode(value);
}

/** A page hook whose result is used but cannot be mocked safely refuses the unit test. */
export function pageHookRefusals(pageHooks: HookBindingModel[]): Diagnostic[] {
  return pageHooks
    .filter((b) => b.resultFixture?.unavailable)
    .map((b) => ({
      code: 'HOOK_RESULT_NOT_MOCKABLE',
      severity: 'error' as const,
      message: `"${b.hookName}" is mocked in unit tests, but no safe value can be built for what it returns: ${b.resultFixture!.unavailable}`,
    }));
}

export function pageHookEnv(pageHooks: HookBindingModel[]): RenderEnv {
  return unitHookEnv(pageHooks, (b) => pageHookDefault(b));
}

/**
 * `<Button onClick={goToLogin}>Log In</Button>` with `goToLogin` from a page hook: the
 * test returns a fresh `vi.fn()` for it, clicks the button and checks the call.
 */
export function addPageHookClickScenarios(
  view: ComponentModel,
  pageHooks: HookBindingModel[],
  scenarios: TestScenarioModel[],
  skipped: SkippedScenarioModel[]
): void {
  const base = buildRequiredPropsAndArrangement(view.props);
  const seen = new Set<string>();
  for (const interaction of view.interactions) {
    if (interaction.event !== 'onClick' || interaction.handlerProp || !interaction.handlerName) continue;
    const owner = pageHooks.find((b) => b.destructuredProps?.includes(interaction.handlerName!));
    const value = owner?.resultFixture?.value;
    if (!owner || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const field = owner.destructuredFields?.[interaction.handlerName] ?? interaction.handlerName;
    const current = (value as Record<string, unknown>)[field];
    if (!(current instanceof FixtureExpr) || current.code !== 'vi.fn()') continue;

    const text = interaction.elementText?.trim();
    const title = `calls ${field} from ${owner.hookName} when ${text ? `"${text}"` : 'its button'} is clicked`;
    if (!text) {
      skipped.push({ title, reason: 'the clicked element has no fixed text (none, or text that depends on a condition or value) to find it by.' });
      continue;
    }
    if (seen.has(text)) continue;
    if (!isRenderedWith(interaction.visibleWhen, view, base.props)) {
      skipped.push({ title, reason: hiddenReason(interaction.visibleWhen) });
      continue;
    }
    const button = view.elements.find((el) => el.role === 'button' && el.textContent?.trim() === text);
    if (!button) {
      skipped.push({ title, reason: `no button with the text "${text}" was found to click.` });
      continue;
    }
    if (button.disabledProp || button.disabledState) {
      skipped.push({ title, reason: 'the button can be disabled, and whether it is on first render is not known.' });
      continue;
    }

    const mockName = `mock${field.charAt(0).toUpperCase()}${field.slice(1)}`;
    seen.add(text);
    scenarios.push({
      title: `calls ${field} from ${owner.hookName} when "${text}" is clicked`,
      evidence: [
        evidenceAt(view, 'click-handler', interaction, visibilityConfidence(view, interaction.visibleWhen)),
        // the rest of the mocked result comes from the hook's source, type or ruckus.json
        evidenceAt(view, 'page-hook-result', owner, 'medium'),
      ],
      props: base.props,
      arrangement: [...base.arrangement, { statement: `const ${mockName} = vi.fn();` }],
      mockOverrides: [
        {
          exportName: owner.hookName,
          behavior: 'return',
          valueExpression: `${fixtureCode({ ...(value as Record<string, unknown>), [field]: new FixtureExpr(mockName) })} as any`,
        },
      ],
      actions: [{ kind: 'click', targetQuery: text, queryBy: 'role' }],
      assertions: [{ kind: 'called', target: mockName }],
    });
  }
}
