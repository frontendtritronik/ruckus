/**
 * Runs the Trivy binary installed on the Jenkins agent (Linux or Windows).
 * No shell is involved: arguments are passed as an array, so paths with spaces or quotes are safe.
 */
import { spawnSync } from 'child_process';

export interface TrivyScanOptions {
    /** Folder that contains package-lock.json, yarn.lock or pnpm-lock.yaml */
    directory: string;
    /** Where the JSON report is written */
    outputFile: string;
    /** Optional cache folder (Trivy's vulnerability database) */
    cacheDir?: string;
    /** Path or name of the trivy executable; default 'trivy' from PATH */
    executable?: string;
    /** Reuse the database downloaded by an earlier scan of this run (same data for baseline and candidate) */
    skipDbUpdate?: boolean;
}

/**
 * Arguments for a dependency-only scan. Baseline and candidate must use exactly the same arguments,
 * otherwise the comparison would report differences caused by the settings instead of the update.
 */
export function trivyScanArgs(options: TrivyScanOptions): string[] {
    return [
        'fs',
        '--scanners', 'vuln',
        '--format', 'json',
        '--output', options.outputFile,
        // Only the lockfile matters; an installed node_modules would add duplicate findings
        '--skip-dirs', '**/node_modules',
        '--exit-code', '0',
        '--quiet',
        // Development dependencies run in CI and builds too, so they are scanned as well
        '--include-dev-deps',
        ...(options.cacheDir ? ['--cache-dir', options.cacheDir] : []),
        ...(options.skipDbUpdate ? ['--skip-db-update'] : []),
        options.directory
    ];
}

/** Parses 'trivy --version --format json' output ({"Version":"0.72.0", ...}) or the plain text form. */
export function parseTrivyVersion(output: string): string | null {
    try {
        const json = JSON.parse(output);
        if (typeof json?.Version === 'string') return json.Version.replace(/^v/, '');
    } catch {
        // plain text: "Version: 0.72.0"
    }
    const match = output.match(/Version:\s*v?(\d+\.\d+\.\d+)/);
    return match?.[1] ?? null;
}

/** Installed Trivy version, or null when Trivy is missing. Reported so baseline and candidate scans are traceable. */
export function trivyVersion(executable = 'trivy'): string | null {
    const result = spawnSync(executable, ['--version', '--format', 'json'], { encoding: 'utf-8', shell: false, windowsHide: true });
    if (result.error || result.status !== 0) return null;
    return parseTrivyVersion(result.stdout ?? '');
}

export interface TrivyScanResult {
    ok: boolean;
    error?: string;
}

export function runTrivyScan(options: TrivyScanOptions): TrivyScanResult {
    const result = spawnSync(options.executable ?? 'trivy', trivyScanArgs(options), {
        encoding: 'utf-8',
        shell: false,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024
    });
    if (result.error) {
        const code = (result.error as NodeJS.ErrnoException).code;
        return {
            ok: false,
            error: code !== 'ENOENT' ? result.error.message
                : options.executable
                    ? `Trivy not found at '${options.executable}'.`
                    : 'Trivy is not installed on this Jenkins agent (or not on PATH). See README > Jenkins Automation for Renovate, Step 1b.'
        };
    }
    if (result.status !== 0) {
        const stderr = (result.stderr ?? '').trim().split('\n').slice(-5).join('\n');
        return { ok: false, error: `Trivy exited with code ${result.status}${stderr ? `: ${stderr}` : ''}` };
    }
    return { ok: true };
}
