/**
 * Baseline validation: install/test/build on the commit a candidate branched from, run only when the
 * candidate itself fails. It tells "the update broke it" apart from "the development branch was already
 * broken". Results are cached per commit and Node.js version in the Jenkins workspace (.ruckus), so a broken
 * development branch is checked once, not once per Renovate branch and run.
 */
import * as fs from 'fs';
import * as path from 'path';
import { extractErrorLines } from '../remediation/evidence-pack';
import { BaselineCheck, ValidationStepName } from '../reporting/status-policy';
import { ValidateApplicationOptions, validateApplication } from '../validation/run-validation';
import { RepoWorkspace } from './workspace';

export interface CommitCheck {
    result: 'passed' | 'failed' | 'error';
    failedStep?: string;
    failedStepName?: ValidationStepName;
    errorLines?: string[];
    error?: string;
}

const MAX_CACHE_ENTRIES = 200;

export class BaselineValidator {
    private readonly cache: Record<string, CommitCheck & { checkedAt: string }>;

    constructor(private readonly options: {
        workspace: RepoWorkspace;
        cacheFile: string;
        logDir: string;
        timeoutMs?: number;
        /** Where pnpm / Yarn are installed when PATH has no suitable version */
        toolsRoot?: string;
        tools?: ValidateApplicationOptions['tools'];
        log?: (message: string) => void;
        /** Tests only: replaces the real install/test/build */
        run?: (sha: string, logFile: string) => Promise<CommitCheck>;
    }) {
        try {
            this.cache = JSON.parse(fs.readFileSync(options.cacheFile, 'utf-8'));
        } catch {
            this.cache = {};
        }
    }

    private key(sha: string): string {
        return `${sha}|node${process.versions.node}`;
    }

    async check(sha: string): Promise<CommitCheck> {
        const cached = this.cache[this.key(sha)];
        if (cached) return cached;

        this.options.log?.(`   checking the development branch at ${sha.slice(0, 7)} (install, test, build)…`);
        const logFile = path.join(this.options.logDir, `${sha.slice(0, 12)}.log`);
        fs.mkdirSync(this.options.logDir, { recursive: true });
        const result = this.options.run ? await this.options.run(sha, logFile) : await this.runReal(sha, logFile);

        // A check that could not run says nothing about the commit: try again next time
        if (result.result !== 'error') {
            this.cache[this.key(sha)] = { ...result, checkedAt: new Date().toISOString() };
            this.save();
        }
        return result;
    }

    private async runReal(sha: string, logFile: string): Promise<CommitCheck> {
        let worktree: string | null = null;
        try {
            worktree = this.options.workspace.addWorktree(sha, `baseline-${sha.slice(0, 12)}`);
            const validation = await validateApplication({ dir: worktree, logFile, timeoutMs: this.options.timeoutMs, toolsRoot: this.options.toolsRoot, tools: this.options.tools });
            if (validation.status === 'passed') return { result: 'passed' };
            if (validation.status === 'error') return { result: 'error', error: validation.error };
            return {
                result: 'failed',
                failedStep: validation.failedStep,
                failedStepName: validation.failedStepName,
                errorLines: extractErrorLines(fs.readFileSync(logFile, 'utf-8'))
            };
        } catch (error) {
            return { result: 'error', error: (error as Error).message };
        } finally {
            if (worktree) this.options.workspace.removeWorktree(worktree);
        }
    }

    private save(): void {
        const entries = Object.entries(this.cache).sort((a, b) => b[1].checkedAt.localeCompare(a[1].checkedAt)).slice(0, MAX_CACHE_ENTRIES);
        fs.mkdirSync(path.dirname(this.options.cacheFile), { recursive: true });
        fs.writeFileSync(this.options.cacheFile, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
    }
}

/**
 * Checks the candidate's base commit; when that fails and the base branch has moved on, also its current
 * head, to tell a broken development branch from a branch that started from an old broken commit.
 */
export async function checkBaseline(validator: BaselineValidator, baseSha: string, headSha: string | null): Promise<BaselineCheck> {
    const base = await validator.check(baseSha);
    const check: BaselineCheck = { sha: baseSha, ...base };
    if (base.result === 'failed' && headSha && headSha !== baseSha) {
        const head = await validator.check(headSha);
        check.head = { sha: headSha, result: head.result, ...(head.failedStep ? { failedStep: head.failedStep } : {}) };
    }
    return check;
}
