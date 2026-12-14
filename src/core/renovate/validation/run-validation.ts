/**
 * Gate 3 (application validation) for one candidate checkout:
 *   1. install from the lockfile without changing it (npm ci / yarn install --frozen-lockfile)
 *   2. the 'test' script, if package.json has a real one
 *   3. the 'build' script, if package.json has one
 * No typecheck or lint. The result lists exactly what ran.
 *
 * Install scripts of dependencies and the project's own scripts run here, so the child processes get an
 * environment without tokens, secrets or Renovate settings.
 */
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ValidationGateResult } from '../reporting/status-policy';
import { PackageManager, RootManifest, bothLockfilesNote, detectPackageManager, needsLockfileChoice } from '../impact/lockfile';
import { firstCommittedLockfile } from '../impact/git-source';

/** The script 'npm init' writes; it always fails, so it does not count as a test script. */
const NPM_DEFAULT_TEST = /^echo "Error: no test specified" && exit 1$/;

export const YARN_FALLBACK = 'npx --yes yarn@1.22.22';

export interface ValidationStep {
    name: 'install' | 'test' | 'build';
    command: string;
}

export function hasRealScript(manifest: RootManifest, name: 'test' | 'build'): boolean {
    const script = manifest.scripts?.[name];
    if (typeof script !== 'string' || !script.trim()) return false;
    return !(name === 'test' && NPM_DEFAULT_TEST.test(script.trim()));
}

export function validationSteps(manager: PackageManager, manifest: RootManifest, yarnCommand = 'yarn'): ValidationStep[] {
    const run = (script: string) => manager === 'npm' ? `npm run ${script}` : `${yarnCommand} run ${script}`;
    const steps: ValidationStep[] = [{
        name: 'install',
        command: manager === 'npm' ? 'npm ci --no-audit --no-fund' : `${yarnCommand} install --frozen-lockfile --non-interactive`
    }];
    if (hasRealScript(manifest, 'test')) steps.push({ name: 'test', command: run('test') });
    if (hasRealScript(manifest, 'build')) steps.push({ name: 'build', command: run('build') });
    return steps;
}

/** 'yarn' when Yarn 1 is on PATH, otherwise Yarn 1 through npx. */
export function yarnCommand(): string {
    const result = spawnSync('yarn --version', { shell: true, encoding: 'utf-8', windowsHide: true });
    return result.status === 0 && /^1\./.test((result.stdout ?? '').trim()) ? 'yarn' : YARN_FALLBACK;
}

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|^RENOVATE_|^GIT_CONFIG_|^RUCKUS_/i;

/** The environment for untrusted scripts: secrets removed, CI mode on. */
export function sanitizedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(env)) {
        if (!SECRET_NAME.test(key)) clean[key] = value;
    }
    clean.CI = 'true';
    clean.npm_config_audit = 'false';
    clean.npm_config_fund = 'false';
    clean.npm_config_update_notifier = 'false';
    return clean;
}

function killTree(pid: number | undefined): void {
    if (!pid) return;
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    }
}

export interface StepOutcome {
    exitCode: number | null;
    timedOut: boolean;
    /** The command could not be started at all */
    spawnError?: string;
}

/** Runs one fixed command string (no user input) through the shell and appends its output to the log. */
export function runStep(command: string, cwd: string, logFile: string, timeoutMs: number): Promise<StepOutcome> {
    return new Promise(resolve => {
        fs.appendFileSync(logFile, `\n$ ${command}\n`);
        const child = spawn(command, {
            cwd,
            shell: true,
            env: sanitizedEnv(),
            windowsHide: true,
            // Own process group on Linux, so a timeout can stop the whole tree
            detached: process.platform !== 'win32'
        });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
        const write = (chunk: Buffer) => fs.appendFileSync(logFile, chunk);
        child.stdout?.on('data', write);
        child.stderr?.on('data', write);
        child.on('error', error => {
            clearTimeout(timer);
            resolve({ exitCode: null, timedOut: false, spawnError: error.message });
        });
        child.on('close', code => {
            clearTimeout(timer);
            fs.appendFileSync(logFile, `\n[exit code ${code}${timedOut ? ', stopped after timeout' : ''}]\n`);
            resolve({ exitCode: code, timedOut });
        });
    });
}

/** The command without its flags, for statuses and reports: 'npm ci', 'yarn run build'. */
export function stepLabel(command: string): string {
    return command.replace(/^npx --yes yarn@[\d.]+/, 'yarn').split(' ').filter(part => !part.startsWith('--')).join(' ');
}

/** Last lines of a log, for reports. */
export function logTail(logFile: string, lines = 40): string {
    if (!fs.existsSync(logFile)) return '';
    return fs.readFileSync(logFile, 'utf-8').split(/\r?\n/).slice(-lines).join('\n');
}

export async function validateApplication(options: { dir: string; logFile: string; timeoutMs?: number; yarn?: string }): Promise<ValidationGateResult> {
    const { dir, logFile } = options;
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, `Ruckus application validation in ${dir}\n`);

    let manifest: RootManifest;
    let manager: PackageManager;
    try {
        manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
        const hasPackageLock = fs.existsSync(path.join(dir, 'package-lock.json'));
        const hasYarnLock = fs.existsSync(path.join(dir, 'yarn.lock'));
        const choice = needsLockfileChoice(manifest, hasPackageLock, hasYarnLock);
        manager = detectPackageManager({ packageJson: manifest, hasPackageLock, hasYarnLock, committedFirst: choice ? firstCommittedLockfile(dir, 'HEAD') : null });
        if (choice) fs.appendFileSync(logFile, `${bothLockfilesNote(manager)}\n`);
    } catch (error) {
        return { status: 'error', error: (error as Error).message };
    }

    const steps = validationSteps(manager, manifest, manager === 'yarn' ? options.yarn ?? yarnCommand() : 'yarn');
    const ran: string[] = [];
    for (const step of steps) {
        const outcome = await runStep(step.command, dir, logFile, options.timeoutMs ?? 30 * 60_000);
        if (outcome.spawnError) return { status: 'error', error: `Could not start '${step.command}': ${outcome.spawnError}` };
        // 127 (sh) / 9009 (cmd): command not found, an agent problem rather than a broken candidate
        if (step.name === 'install' && (outcome.exitCode === 127 || outcome.exitCode === 9009)) {
            return { status: 'error', error: `'${step.command.split(' ')[0]}' is not available on this agent` };
        }
        ran.push(stepLabel(step.command));
        if (outcome.timedOut) return { status: 'failed', ran, failedStep: `${stepLabel(step.command)} (timed out)`, failedStepName: step.name };
        if (outcome.exitCode !== 0) return { status: 'failed', ran, failedStep: stepLabel(step.command), failedStepName: step.name };
    }
    return { status: 'passed', ran };
}
