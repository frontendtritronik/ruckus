import { analyzeBasicComponent } from '../../analyzer/basic-analyzer.js';
import { analyzeIntermediateComponent } from '../../analyzer/intermediate-analyzer.js';
import { parseTsxFile } from '../../analyzer/tsx-parser.js';
import {
  MODE_PROFILES,
  type ModeName,
  type TestType,
} from '../../model/component-model.js';
import { resolveComponentImportPath } from '../../renderer/import-path.js';
import { renderVitestFile } from '../../renderer/vitest-renderer.js';
import { applyConfidencePolicy, scenarioConfidence } from '../../scenarios/evidence.js';
import { formatRunReport, runGeneratedTest } from './run-generated-test.js';
import { planBasicScenarios } from '../../scenarios/basic-scenarios.js';
import { planIntermediateScenarios } from '../../scenarios/intermediate-scenarios.js';
import { planAdvancedScenarios } from '../../scenarios/advanced-scenarios.js';
import { validateGeneratedTestSource } from '../../validation/generated-source-validation.js';
import { resolveOutputTestPath } from '../../writer/output-path.js';
import { safeWriteTestFile } from '../../writer/safe-write.js';
import { analyzeAdvancedComponent } from '../../analyzer/advanced-analyzer.js';
import { planAdvancedIntegrationScenarios } from '../../scenarios/advanced-integration-scenarios.js';
import type { Diagnostic } from '../../model/diagnostic.js';
import { loadTestProviders, type TestProviderDefinition } from '../../config/test-providers.js';
import { loadDeclaredFixtures, type DeclaredFixtures } from '../../config/test-fixtures.js';
import * as path from 'node:path';

export interface CreateTestOptions {
  componentPath: string;
  mode?: ModeName;
  type?: TestType;
  output?: string;
  dryRun?: boolean;
  force?: boolean;
  /** ruckus.json holding `testProviders` (Advanced mode). Defaults to ./ruckus.json. */
  configPath?: string;
  /** Run the written test file with the project's Vitest (the CLI does unless --no-run). */
  run?: boolean;
}

export interface CreateTestResult {
  exitCode: number;
  output: string;
  generatedCode?: string;
  outputPath?: string;
}

export function parseCreateTestArgs(args: string[]): CreateTestOptions | { error: string } {
  const componentPath = args[0];
  if (!componentPath || componentPath.startsWith('--')) {
    return {
      error:
        'Component path is required.\nUsage: fe-toolkit create test <component-path> [--mode <basic|intermediate|advanced>] [--type <unit|integration>] [--output <path>] [--dry-run] [--force] [--no-run]',
    };
  }

  const options: CreateTestOptions = { componentPath, run: true };

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const [flag, inlineValue] = arg.split('=');

    const readValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        i++;
        return next;
      }
      return undefined;
    };

    switch (flag) {
      case '--mode': {
        const val = readValue();
        if (!val) return { error: 'Missing value for --mode.' };
        options.mode = val as ModeName;
        break;
      }
      case '--type': {
        const val = readValue();
        if (!val) return { error: 'Missing value for --type.' };
        options.type = val as TestType;
        break;
      }
      case '--output': {
        const val = readValue();
        if (!val) return { error: 'Missing value for --output.' };
        options.output = val;
        break;
      }
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--force':
        options.force = true;
        break;
      case '--no-run':
        options.run = false;
        break;
      default:
        return { error: `Unknown option "${arg}" for "create test".` };
    }
  }

  return options;
}

/**
 * The CLI flow: generate, print the result, then run the written file with the project's
 * Vitest and print how it went. Exit code: 0 created (and passing, or not run), 1 not
 * generated, 2 created but its tests fail.
 */
export function runCreateTestAndValidate(options: CreateTestOptions, log: (text: string) => void = console.log): number {
  const result = runCreateTest(options);
  log(result.output);
  if (result.exitCode !== 0 || options.dryRun || options.run === false || !result.outputPath) return result.exitCode;

  log(`\nRunning the generated test with the project's Vitest...`);
  const report = formatRunReport(runGeneratedTest(result.outputPath));
  log(report.lines.join('\n'));
  return report.exitCode;
}

export function runCreateTest(options: CreateTestOptions): CreateTestResult {
  const mode: ModeName = options.mode ?? 'basic';
  const type: TestType = options.type ?? 'unit';

  const profile = MODE_PROFILES[mode];
  if (!profile) {
    return {
      exitCode: 1,
      output: `Invalid mode "${mode}". Supported modes: basic, intermediate, advanced.`,
    };
  }

  if (!profile.allowedTestTypes.includes(type)) {
    return {
      exitCode: 1,
      output: `Invalid combination: --mode ${mode} does not support --type ${type}. Allowed test types for ${mode}: ${profile.allowedTestTypes.join(', ')}.`,
    };
  }

  const parsed = parseTsxFile(options.componentPath);
  if (!parsed.sourceFile) {
    return {
      exitCode: 1,
      output: parsed.diagnostics.map((d) => `[${d.code}] ${d.message}`).join('\n'),
    };
  }

  // Providers declared by the developer: only Advanced mode plans providers
  let testProviders: TestProviderDefinition[] = [];
  let fixtures: DeclaredFixtures = {};
  const configPath = options.configPath ?? path.join(process.cwd(), 'ruckus.json');
  if (mode === 'advanced') {
    const loaded = loadTestProviders(configPath);
    if (loaded.diagnostics.length > 0) {
      return {
        exitCode: 1,
        output: [
          `Invalid "testProviders" in ${configPath}:`,
          ...loaded.diagnostics.map((d) => `- [${d.code}] ${d.message}`),
        ].join('\n'),
      };
    }
    testProviders = loaded.providers;
  }
  // Fixtures feed Advanced data scenarios and the mocks of page hooks (Intermediate too)
  if (mode !== 'basic') {
    const declared = loadDeclaredFixtures(configPath);
    if (declared.diagnostics.length > 0) {
      return {
        exitCode: 1,
        output: [
          `Invalid "fixtures" in ${configPath}:`,
          ...declared.diagnostics.map((d) => `- [${d.code}] ${d.message}`),
        ].join('\n'),
      };
    }
    fixtures = declared.fixtures;
  }

  const componentModel =
    mode === 'advanced'
      ? analyzeAdvancedComponent(parsed.sourceFile, { testProviders, fixtures })
      : mode === 'intermediate'
        ? analyzeIntermediateComponent(parsed.sourceFile, { fixtures })
        : analyzeBasicComponent(parsed.sourceFile);

  const outputPath = resolveOutputTestPath(parsed.resolvedPath, options.output, type);
  const importPath = resolveComponentImportPath(outputPath, parsed.resolvedPath);

  const plan =
    mode === 'advanced'
      ? type === 'integration'
        ? planAdvancedIntegrationScenarios(componentModel, importPath, outputPath)
        : planAdvancedScenarios(componentModel, importPath, outputPath)
      : mode === 'intermediate'
        ? planIntermediateScenarios(componentModel, importPath, outputPath)
        : planBasicScenarios(componentModel, importPath);

  const modeLabel = `${mode.charAt(0).toUpperCase()}${mode.slice(1)}`;

  // Confidence policy: scenarios without evidence, or with low confidence, become drafts
  if (plan.testFileModel) {
    plan.testFileModel = applyConfidencePolicy(plan.testFileModel);
    if (plan.testFileModel.scenarios.length === 0) {
      plan.diagnostics.push({
        code: 'NO_CONFIDENT_SCENARIO',
        severity: 'error',
        message: `Every scenario is a draft: ${(plan.testFileModel.skipped ?? []).map((s) => `${s.title} (${s.reason})`).join('; ')}`,
      });
      plan.testFileModel = null;
    }
  }

  if (!plan.testFileModel) {
    const reasons = plan.diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => `- ${d.message}`)
      .join('\n');

    return {
      exitCode: 1,
      output: [
        `Analyzing ${componentModel.name}...`,
        '',
        `Component contains unsupported dependencies or patterns for ${modeLabel} mode (--type ${type}).`,
        'Automatic test generation was skipped.',
        reasons,
      ].join('\n'),
    };
  }

  const generatedCode = renderVitestFile(plan.testFileModel);
  const validationErrors = validateGeneratedTestSource(generatedCode, outputPath);
  if (validationErrors.length > 0) {
    return {
      exitCode: 1,
      output: `Generated source failed validation:\n${validationErrors.map((e) => e.message).join('\n')}`,
    };
  }

  const writeResult = safeWriteTestFile({
    outputPath,
    content: generatedCode,
    dryRun: options.dryRun,
    force: options.force,
  });

  if (!writeResult.written && !options.dryRun) {
    return {
      exitCode: 1,
      output: writeResult.reason ?? 'Failed to write output file.',
    };
  }

  const scenarioSummary = plan.testFileModel.scenarios
    .map((s) => `✓ ${s.title}${scenarioConfidence(s.evidence) === 'medium' ? ' (medium confidence: relies on a generated mock value)' : ''}`)
    .join('\n');

  const lines = [
    `Analyzing ${componentModel.name}...`,
    '',
    `Generated scenarios (${modeLabel}, --type ${type}):`,
    scenarioSummary,
    ...formatNotes(plan.testFileModel.skipped ?? [], plan.diagnostics),
    '',
    options.dryRun ? `Dry run preview (${outputPath}):` : 'Created:',
    options.dryRun ? generatedCode : outputPath,
  ];

  return {
    exitCode: 0,
    output: lines.join('\n'),
    generatedCode,
    outputPath,
  };
}

function formatNotes(
  skipped: Array<{ title: string; reason: string }>,
  diagnostics: Diagnostic[]
): string[] {
  const lines: string[] = [];
  if (skipped.length > 0) {
    lines.push('', 'Skipped scenarios:');
    for (const s of skipped) lines.push(`- ${s.title}: ${s.reason}`);
  }
  const warnings = diagnostics.filter((d) => d.severity === 'warning');
  if (warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of warnings) lines.push(`- [${w.code}] ${w.message}`);
  }
  return lines;
}
