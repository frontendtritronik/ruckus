/**
 * 'ruckus renovate validate': runs the three gates on every renovate/* branch and posts the three
 * 'ruckus/*' commit statuses on the commit it checked. Renovate (prCreation 'status-success') opens the
 * PR in its next pass once all three are green.
 *
 * Every candidate is checked on every run: the vulnerability database changes daily. Only a passed
 * application validation of the same commit is reused (it cannot change); failures are retried.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ProviderClient } from '../../providers/client';
import { analyzeImpact, readProjectAt } from '../impact/analyze';
import { mergeBase } from '../impact/git-source';
import { ImpactReport, applyValidationOutcome, renderImpactMarkdown, toImpactGateResult } from '../impact/impact-report';
import { ManifestFetcher } from '../impact/manifest-diff';
import { GitHubReleaseSource } from '../release/github-releases';
import { renderCandidateReport } from '../reporting/markdown-renderer';
import { GateDecision, ImpactGateResult, STATUS_CONTEXT, ValidationGateResult, decideCandidate } from '../reporting/status-policy';
import { CveComparison, compareTrivyReports, cveError, renderCveMarkdown } from '../security/cve-delta';
import { TrivyScanOptions, TrivyScanResult, runTrivyScan } from '../security/trivy';
import { logTail, validateApplication } from '../validation/run-validation';
import { PipelineContext, artifactUrl } from './context';
import { Candidate, RepoWorkspace, safeName } from './workspace';

export interface CandidateResult {
    branch: string;
    sha: string;
    baselineSha: string | null;
    decision: GateDecision;
    impactOverall: string | null;
    cveStatus: CveComparison['status'];
    validation: ValidationGateResult;
    validationReused: boolean;
    /** Folder under the reports directory */
    folder: string;
    statusesPosted: boolean;
}

export interface ValidateOptions {
    context: PipelineContext;
    client: ProviderClient;
    workspace: RepoWorkspace;
    fetchManifest: ManifestFetcher | null;
    releaseSource: GitHubReleaseSource | null;
    trivyExecutable?: string;
    /** Tests only: replaces the Trivy binary */
    scanner?: (options: TrivyScanOptions) => TrivyScanResult;
    /** Run the application validation even when the same commit passed before */
    revalidate?: boolean;
    /** Only these branches */
    only?: string[];
    timeoutMs?: number;
    log?: (message: string) => void;
}

/** 'Passed: npm ci, npm run test' -> ['npm ci', 'npm run test'] */
export function reusableValidation(description: string): string[] | null {
    const match = description.match(/^Passed: (.*)$/);
    if (!match) return null;
    return match[1] === 'install only' ? [] : match[1]!.split(', ').map(s => s.trim()).filter(Boolean);
}

function writeLockfiles(cwd: string, sha: string, dir: string): void {
    const project = readProjectAt(cwd, sha);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(project.manifest, null, 2));
    fs.writeFileSync(path.join(dir, project.manager === 'npm' ? 'package-lock.json' : 'yarn.lock'), project.lockText);
}

export async function validateCandidates(options: ValidateOptions): Promise<CandidateResult[]> {
    const { context, client, workspace } = options;
    const log = options.log ?? (() => {});
    workspace.sync();
    let candidates: Candidate[] = workspace.candidates();
    if (options.only?.length) candidates = candidates.filter(c => options.only!.includes(c.branch));
    log(`${candidates.length} Renovate branch(es) to check against ${workspace.baseRef()}.`);

    // The reports folder belongs to this command: start clean so deleted branches leave no stale reports
    fs.rmSync(context.reportsDir, { recursive: true, force: true });
    fs.mkdirSync(context.reportsDir, { recursive: true });
    const trivyCache = path.join(context.workRoot, 'trivy-cache');
    let databaseReady = false;
    const results: CandidateResult[] = [];

    for (const candidate of candidates) {
        const folder = safeName(candidate.branch);
        const outDir = path.join(context.reportsDir, folder);
        fs.rmSync(outDir, { recursive: true, force: true });
        fs.mkdirSync(outDir, { recursive: true });
        log(`\n${candidate.branch} @ ${candidate.sha.slice(0, 7)}`);

        let baselineSha: string | null = null;
        let setupError: string | undefined;
        try {
            baselineSha = mergeBase(workspace.dir, workspace.baseRef(), candidate.sha);
        } catch (error) {
            setupError = (error as Error).message;
        }

        // Gate 1: dependency impact
        let impact: ImpactReport | null = null;
        let impactError = setupError;
        if (baselineSha) {
            try {
                impact = await analyzeImpact({
                    cwd: workspace.dir,
                    baseline: { ref: `merge-base with ${context.baseBranch}`, sha: baselineSha },
                    candidate: { ref: candidate.branch, sha: candidate.sha },
                    fetchManifest: options.fetchManifest,
                    releaseSource: options.releaseSource
                });
            } catch (error) {
                impactError = (error as Error).message;
            }
        }
        log(`   impact: ${impact?.overall ?? `failed (${impactError})`}`);

        // Gate 2: CVE delta, both sides scanned with identical settings and the same database
        let cve: CveComparison;
        if (!baselineSha) {
            cve = cveError(setupError ?? 'no baseline');
        } else {
            try {
                const scanRoot = path.join(context.workRoot, 'scan', folder);
                const reports: unknown[] = [];
                for (const [side, sha] of [['baseline', baselineSha], ['candidate', candidate.sha]] as const) {
                    const dir = path.join(scanRoot, side);
                    writeLockfiles(workspace.dir, sha, dir);
                    const output = path.join(scanRoot, `${side}.json`);
                    const scan = (options.scanner ?? runTrivyScan)({ directory: dir, outputFile: output, cacheDir: trivyCache, executable: options.trivyExecutable, skipDbUpdate: databaseReady });
                    if (!scan.ok) throw new Error(scan.error);
                    databaseReady = true;
                    reports.push(JSON.parse(fs.readFileSync(output, 'utf-8')));
                }
                cve = compareTrivyReports(reports[0], reports[1]);
            } catch (error) {
                cve = cveError((error as Error).message);
            }
        }
        log(`   cve: ${cve.status}${cve.error ? ` (${cve.error})` : ''}`);

        // Gate 3: application validation (a pass of the same commit is reused)
        let validation: ValidationGateResult | null = null;
        let validationReused = false;
        if (!options.revalidate) {
            try {
                const previous = (await client.getCommitStatuses(candidate.sha)).find(s => s.context === STATUS_CONTEXT.application && s.state === 'success');
                const ran = previous ? reusableValidation(previous.description) : null;
                if (ran) {
                    validation = { status: 'passed', ran };
                    validationReused = true;
                }
            } catch {
                // Statuses unreadable: just validate
            }
        }
        const logFile = path.join(outDir, 'validation.log');
        if (!validation) {
            let worktree: string | null = null;
            try {
                worktree = workspace.addWorktree(candidate.sha, folder);
                validation = await validateApplication({ dir: worktree, logFile, timeoutMs: options.timeoutMs });
            } catch (error) {
                validation = { status: 'error', error: (error as Error).message };
            } finally {
                if (worktree) workspace.removeWorktree(worktree);
            }
        }
        log(`   application: ${validation.status}${validation.status === 'failed' ? ` at ${validation.failedStep}` : ''}${validationReused ? ' (reused)' : ''}`);

        if (impact && validation.status !== 'error') impact = applyValidationOutcome(impact, validation.status);
        const impactGate: ImpactGateResult = impact ? toImpactGateResult(impact) : { error: impactError ?? 'unknown error', statuses: [], majorUpdate: false };
        const decision = decideCandidate(impactGate, cve, validation);
        log(`   decision: ${decision.decision}${decision.unknownReason ? ` (${decision.unknownReason})` : ''}`);

        const reportUrl = artifactUrl(context, `${folder}/report.md`);
        const report = renderCandidateReport({
            branch: candidate.branch,
            sha: candidate.sha,
            decision,
            impact,
            impactError,
            cve,
            validation,
            validationReused,
            validationLogTail: validation.status === 'failed' ? logTail(logFile) : undefined,
            reportUrl,
            dryRun: context.dryRun
        });

        let statusesPosted = false;
        if (!context.dryRun) {
            try {
                for (const status of decision.statuses) {
                    await client.setCommitStatus(candidate.sha, { ...status, targetUrl: reportUrl });
                }
                statusesPosted = true;
            } catch (error) {
                log(`   could not post statuses: ${(error as Error).message}`);
            }
        }

        const result: CandidateResult = {
            branch: candidate.branch,
            sha: candidate.sha,
            baselineSha,
            decision,
            impactOverall: impact?.overall ?? null,
            cveStatus: cve.status,
            validation,
            validationReused,
            folder,
            statusesPosted
        };
        fs.writeFileSync(path.join(outDir, 'report.md'), report);
        if (impact) {
            fs.writeFileSync(path.join(outDir, 'dependency-impact.json'), `${JSON.stringify(impact, null, 2)}\n`);
            fs.writeFileSync(path.join(outDir, 'dependency-impact.md'), renderImpactMarkdown(impact));
        }
        fs.writeFileSync(path.join(outDir, 'cve-delta.json'), `${JSON.stringify(cve, null, 2)}\n`);
        fs.writeFileSync(path.join(outDir, 'cve-delta.md'), renderCveMarkdown(cve));
        fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
        results.push(result);
    }

    fs.writeFileSync(path.join(context.reportsDir, 'summary.json'), `${JSON.stringify(results, null, 2)}\n`);
    return results;
}

export function readResults(reportsDir: string): CandidateResult[] {
    const file = path.join(reportsDir, 'summary.json');
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
}
