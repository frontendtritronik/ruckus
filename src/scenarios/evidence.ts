import type { ComponentModel, SourceLines } from '../model/component-model.js';
import type { EvidenceConfidence, ScenarioEvidence, SkippedScenarioModel, TestFileModel } from '../model/test-model.js';

/**
 * Evidence for a scenario: the pattern recognized and the source lines it was read from.
 * An item without recorded lines points at the whole component (still a source range).
 */
export function evidenceAt(
  component: ComponentModel,
  pattern: string,
  item: { lines?: SourceLines } | undefined,
  confidence: EvidenceConfidence = 'high',
  file: string = component.sourcePath
): ScenarioEvidence {
  const lines = item?.lines ?? component.lines ?? { start: 1, end: 1 };
  return { pattern, file, lines, confidence };
}

/** The scenario's overall confidence: the weakest of its evidence (none at all counts as low). */
export function scenarioConfidence(evidence: ScenarioEvidence[]): EvidenceConfidence {
  if (evidence.length === 0) return 'low';
  if (evidence.some((e) => e.confidence === 'low')) return 'low';
  return evidence.some((e) => e.confidence === 'medium') ? 'medium' : 'high';
}

/**
 * Confidence policy: a scenario with no evidence, or with low-confidence evidence, is not
 * rendered as a test. It is reported as a draft in the skip list for a developer to review.
 */
export function applyConfidencePolicy(model: TestFileModel): TestFileModel {
  const kept = [];
  const drafts: SkippedScenarioModel[] = [];
  for (const scenario of model.scenarios) {
    const usable = scenario.evidence.filter((e) => e.file && e.lines && e.lines.start > 0);
    if (usable.length === 0) {
      drafts.push({ title: scenario.title, reason: 'draft only: no source evidence was recorded for it.' });
    } else if (scenarioConfidence(usable) === 'low') {
      drafts.push({
        title: scenario.title,
        reason: `draft only: low-confidence evidence (${usable.map((e) => e.pattern).join(', ')}); review it before turning it into a test.`,
      });
    } else {
      kept.push(scenario);
    }
  }
  if (drafts.length === 0) return model;
  return { ...model, scenarios: kept, skipped: [...(model.skipped ?? []), ...drafts] };
}

/**
 * 'medium' when the element is on screen only because of a value the generator chose for a
 * mock (a page hook's result, store state): `visibleWhen` names one of `renderEnv`'s keys.
 */
export function visibilityConfidence(component: ComponentModel, visibleWhen: string | undefined): EvidenceConfidence {
  const env = component.renderEnv;
  if (!visibleWhen || !env) return 'high';
  const names = new Set(visibleWhen.match(/[A-Za-z_$][\w$]*/g) ?? []);
  return Object.keys(env).some((key) => names.has(key.split('.')[0]!)) ? 'medium' : 'high';
}

/** A value declared by the developer in ruckus.json counts as written down; a built one does not. */
export function fixtureConfidence(fixture: { source?: string } | undefined): EvidenceConfidence {
  return fixture?.source === 'config' ? 'high' : 'medium';
}
