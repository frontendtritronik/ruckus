import type { ElementModel } from '../model/component-model.js';
import type { UserActionModel } from '../model/test-model.js';

/**
 * Types into every labelled textbox and clicks the submit button. Returns undefined when
 * the form has no detectable submit button.
 */
export function buildSubmitActions(elements: ElementModel[]): UserActionModel[] | undefined {
  // Only controls that render unconditionally: a form behind hook/state branches
  // (`{!data ? <Spinner/> : <form/>}`) is not on screen with default mock values.
  const submit = elements.find(
    (el) => el.role === 'button' && el.inputType === 'submit' && !el.visibleWhen
  );
  const submitName = submit?.textContent ?? submit?.labelText;
  if (!submitName) return undefined;

  const actions: UserActionModel[] = [];
  for (const input of elements) {
    if (input.role !== 'textbox' || input.visibleWhen) continue;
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
    default:
      return `Test ${target}`;
  }
}
