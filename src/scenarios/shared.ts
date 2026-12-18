import * as path from 'node:path';
import type { ComponentModel, ProviderBoundElementModel, ElementModel } from '../model/component-model.js';
import type { Diagnostic } from '../model/diagnostic.js';
import type { UserActionModel } from '../model/test-model.js';

/**
 * Types into every labelled textbox and clicks the submit button. Returns undefined when
 * the form has no detectable submit button.
 */
export function buildSubmitActions(
  elements: ElementModel[],
  isOnScreen: (el: ElementModel) => boolean = (el) => !el.visibleWhen
): UserActionModel[] | undefined {
  // Only controls that are on screen: a form behind hook/state branches
  // (`{!data ? <Spinner/> : <form/>}`) is not rendered with default mock values.
  const submit = elements.find(
    (el) => el.role === 'button' && el.inputType === 'submit' && isOnScreen(el)
  );
  const submitName = submit?.textContent ?? submit?.labelText;
  if (!submitName) return undefined;

  const actions: UserActionModel[] = [];
  for (const input of elements) {
    if (input.role !== 'textbox' || !isOnScreen(input)) continue;
    const target = input.labelText ?? input.placeholder;
    if (!target) continue;
    actions.push({
      kind: 'type',
      targetQuery: target,
      queryBy: input.labelText ? 'label' : 'placeholder',
      value: sampleInputValue(input, target),
    });
  }
  actions.push({ kind: 'click', targetQuery: submitName, queryBy: 'role' });
  return actions;
}

/** Deterministic, type-valid sample input for a textbox. */
export function sampleInputValue(input: ElementModel, target: string): string {
  switch (input.inputType) {
    case 'email':
      return 'user@example.com';
    case 'password':
      return 'Password123!';
    case 'number':
      return '1';
    case 'tel':
      return '0123456789';
    case 'url':
      return 'https://example.com';
    default: {
      // no type: go by the field it edits (`<FormField name="email">`) or its label, so a
      // form schema (`z.string().email()`) accepts the value
      const hint = `${input.fieldName ?? ''} ${target}`;
      if (/e-?mail/i.test(hint)) return 'user@example.com';
      if (/password/i.test(hint)) return 'Password123!';
      if (/phone|mobile/i.test(hint)) return '0123456789';
      if (/\burl\b|website/i.test(hint)) return 'https://example.com';
      return `Test ${target}`;
    }
  }
}

/**
 * Refusals for package components that need a provider the test does not render
 * (`<Authenticated>` without `<Refine>`). `wraps` are the JSX wrappers the test mounts.
 */
export function providerBoundRefusals(
  component: ComponentModel,
  type: 'unit' | 'integration',
  wraps: string[] = []
): Diagnostic[] {
  const refusals: Diagnostic[] = [];
  for (const el of component.providerBoundElements ?? []) {
    // a unit test mocks the hooks the component calls, so what they call does not run
    if (el.hookChain && type === 'unit') continue;
    if (type === 'integration' && wraps.some((w) => new RegExp(`<${el.provider}\\b`).test(w))) continue;
    const where = `${el.file.split(/[\\/]/).pop()}${el.lines ? `:${el.lines.start}` : ''}`;
    if (el.hookChain && el.throwsOutsideProvider) {
      refusals.push({ code: 'PROVIDER_NOT_DECLARED', severity: 'error', message: contextRefusal(el, where) });
      continue;
    }
    if (el.hookChain) {
      refusals.push({
        code: 'PROVIDER_NOT_DECLARED',
        severity: 'error',
        message: `${el.hookChain.join('() → ')}() → ${el.tag}() from "${el.source}" (${where}) only works inside <${el.provider}>, and no ruckus.json "testProviders" entry renders it. Declare one for "${el.source}" with a "wrap" such as "<${el.provider} …>{children}</${el.provider}>", or use --type unit, which mocks ${el.hookChain[0]}().`,
      });
      continue;
    }
    const fix =
      type === 'unit'
        ? `a unit test does not render it. Use --type integration with a ruckus.json "testProviders" entry for "${el.source}" whose "wrap" renders <${el.provider}>.`
        : `and no ruckus.json "testProviders" entry renders it. Declare one for "${el.source}" with a "wrap" such as "<${el.provider} …>{children}</${el.provider}>".`;
    refusals.push({
      code: 'PROVIDER_NOT_DECLARED',
      severity: 'error',
      message: `<${el.tag}> from "${el.source}" (${where}) only works inside <${el.provider}>, ${fix}`,
    });
  }
  return refusals;
}

/**
 * `useRoleForm() → useBreadcrumbLabel()` reads a context created without a default and
 * throws outside its provider: name the provider and give the entry to paste.
 */
function contextRefusal(el: ProviderBoundElementModel, where: string): string {
  const chain = `${[...el.hookChain!, el.tag].join('() → ')}() (${where})`;
  const ctx = el.contextName ?? 'a React Context';
  const created = el.contextFile ? ` (created without a default value in ${el.contextFile.split(/[\\/]/).pop()})` : '';
  const unit = `Or use --type unit, which mocks ${el.hookChain![0]}().`;
  const provider = el.providerComponent;
  if (!provider) {
    return `${chain} reads ${ctx}${created} and throws outside its provider. No exported component that renders <${ctx}.Provider> was found next to it, and no ruckus.json "testProviders" entry covers "${el.source}". Declare one for "${el.source}" with "hooks": ["${el.tag}"] and a "wrap" that renders that provider. ${unit}`;
  }
  const from = el.providerImport ?? `./${path.relative(process.cwd(), el.providerFile!).replace(/\\/g, '/').replace(/\.[jt]sx?$/, '')}`;
  const wrap = el.providerNeedsProps ? `<${provider} …>{children}</${provider}>` : `<${provider}>{children}</${provider}>`;
  const entry = JSON.stringify({ name: provider, module: el.source, hooks: [el.tag], imports: [{ from, named: [provider] }], wrap });
  return (
    `${chain} needs <${provider}> above it: ${el.tag}() reads ${ctx}${created} and throws without it. ` +
    `No ruckus.json "testProviders" entry covers "${el.source}". Add this entry to "testProviders"` +
    `${el.providerNeedsProps ? `, and replace "…" with the props <${provider}> requires` : ''}: ${entry} ${unit}`
  );
}