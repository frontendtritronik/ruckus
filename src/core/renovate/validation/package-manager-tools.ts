/**
 * Makes pnpm and Yarn 1 available without an administrator, like Trivy: a suitable version on PATH is used,
 * otherwise Ruckus installs a pinned one from the npm registry (npm checks its integrity) into its tools
 * folder (Jenkins: .ruckus/<tool>/<version>, 'check': the per-user cache).
 *
 * Two consumers:
 *   - install/test/build gets the tool's folder in front of PATH (per commit: a branch can change the
 *     "packageManager" version);
 *   - Renovate, which runs 'pnpm install --lockfile-only' / 'yarn install' from PATH itself, gets small
 *     launcher scripts in <work>/bin (the Jenkinsfile adds .ruckus/bin to PATH for its two Renovate stages).
 *
 * Upgrading a default: change PNPM_FOR_LOCKFILE / YARN1_VERSION after checking the release notes.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RootManifest, pnpmLockfileVersion } from '../impact/lockfile';

/** pnpm used for a lockfile when neither package.json nor PATH gives a suitable one (major of lockfileVersion -> pnpm) */
export const PNPM_FOR_LOCKFILE: Record<number, string> = { 9: '10.34.10', 6: '8.15.9' };
export const YARN1_VERSION = '1.22.22';

export type ToolName = 'pnpm' | 'yarn';

export type ToolResolution =
    | {
        ok: true;
        name: ToolName;
        version: string;
        /** Folder to put in front of PATH; null when the tool on PATH is used */
        binDir: string | null;
        source: 'path' | 'cached' | 'installed';
        /** Why this version: 'package.json', 'lockfile 9.0' */
        reason?: string;
    }
    | { ok: false; name: ToolName; error: string };

export interface PnpmRequirement {
    /** Exact version from "packageManager": "pnpm@x.y.z" */
    exact?: string;
    /** Majors that write this lockfile format */
    majors: (major: number) => boolean;
    /** Installed when nothing suitable is on PATH */
    fallback: string;
    reason: string;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const major = (version: string) => Number.parseInt(version, 10);

/** Which pnpm a project needs: "packageManager" wins, else any pnpm that writes the lockfile's format */
export function pnpmRequirement(manifest: RootManifest, lockText: string): PnpmRequirement {
    const lockfileVersion = pnpmLockfileVersion(lockText);
    const lockMajor = Number.parseInt(lockfileVersion ?? '9', 10);
    const fallback = PNPM_FOR_LOCKFILE[lockMajor] ?? PNPM_FOR_LOCKFILE[9]!;
    // pnpm 9 and newer write lockfile 9.0, pnpm 8 writes 6.0
    const majors = lockMajor >= 9 ? (m: number) => m >= 9 : (m: number) => m === 8;
    // "pnpm@9.15.0+sha512.abc…": the hash is corepack's; npm checks the registry's integrity instead
    const declared = (manifest.packageManager ?? '').match(/^pnpm@([^+]+)/)?.[1];
    if (declared && VERSION.test(declared)) return { exact: declared, majors, fallback, reason: 'package.json' };
    return { majors, fallback, reason: `lockfile ${lockfileVersion ?? 'unknown'}` };
}

/** env with 'dirs' in front of PATH (the PATH key keeps its case: 'Path' on Windows) */
export function withToolsPath(env: NodeJS.ProcessEnv, dirs: (string | null | undefined)[]): NodeJS.ProcessEnv {
    const extra = dirs.filter((d): d is string => !!d);
    if (!extra.length) return env;
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
    return { ...env, [key]: [...extra, env[key]].filter(Boolean).join(path.delimiter) };
}

/** Version printed by '<name> --version' (from binDir when given), or null when it does not run */
function defaultProbe(name: ToolName, binDir: string | null): string | null {
    if (binDir && !fs.existsSync(path.join(binDir, process.platform === 'win32' ? `${name}.cmd` : name))) return null;
    // Outside the project: pnpm would otherwise switch to the version in its package.json ("packageManager")
    const result = spawnSync(`${name} --version`, { shell: true, encoding: 'utf-8', windowsHide: true, cwd: os.tmpdir(), env: withToolsPath(process.env, [binDir]), timeout: 60_000 });
    if (result.status !== 0) return null;
    const version = (result.stdout ?? '').trim().split(/\r?\n/).pop()?.trim() ?? '';
    return VERSION.test(version) ? version : null;
}

function defaultInstall(name: ToolName, version: string, dir: string): string | null {
    // name and version are checked (VERSION) before they reach the shell; dir is Ruckus' own folder
    const result = spawnSync(`npm install --no-save --no-package-lock --no-audit --no-fund --ignore-scripts --prefix "${dir}" ${name}@${version}`, {
        shell: true, encoding: 'utf-8', windowsHide: true, timeout: 10 * 60_000
    });
    if (result.status === 0) return null;
    const lines = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split(/\r?\n/).filter(line => /ERR|error/i.test(line));
    return lines.slice(-3).join(' ') || `npm exited with code ${result.status}`;
}

export interface ToolOptions {
    /** Ruckus' tools folder; without it only PATH is used */
    toolsRoot?: string;
    /** Tests replace these */
    probe?: (name: ToolName, binDir: string | null) => string | null;
    install?: (name: ToolName, version: string, dir: string) => string | null;
    log?: (message: string) => void;
}

function provide(name: ToolName, version: string, reason: string | undefined, options: ToolOptions): ToolResolution {
    const probe = options.probe ?? defaultProbe;
    if (!options.toolsRoot) return { ok: false, name, error: `${name} ${version} is not on PATH.` };
    const dir = path.join(options.toolsRoot, name, version);
    const binDir = path.join(dir, 'node_modules', '.bin');
    if (probe(name, binDir) === version) return { ok: true, name, version, binDir, source: 'cached', reason };

    options.log?.(`${name} ${version} is not on PATH; installing it from the npm registry`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const error = (options.install ?? defaultInstall)(name, version, dir);
    const installed = error ? null : probe(name, binDir);
    if (installed === version) return { ok: true, name, version, binDir, source: 'installed', reason };
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: false, name, error: `${name} ${version} is not on PATH, and installing it failed (${error ?? `it reports version ${installed ?? 'nothing'}`}). The agent needs access to the npm registry, or install ${name} ${version} on it.` };
}

export function ensurePnpm(requirement: PnpmRequirement, options: ToolOptions = {}): ToolResolution {
    const onPath = (options.probe ?? defaultProbe)('pnpm', null);
    if (onPath && (requirement.exact ? onPath === requirement.exact : requirement.majors(major(onPath)))) {
        return { ok: true, name: 'pnpm', version: onPath, binDir: null, source: 'path', reason: requirement.reason };
    }
    return provide('pnpm', requirement.exact ?? requirement.fallback, requirement.exact ? requirement.reason : `${requirement.reason}${onPath ? `; pnpm ${onPath} on PATH writes another format` : ''}`, options);
}

/** Yarn 1 for Yarn v1 projects (Yarn 2+ lockfiles are rejected earlier) */
export function ensureYarn1(options: ToolOptions = {}): ToolResolution {
    const onPath = (options.probe ?? defaultProbe)('yarn', null);
    if (onPath && major(onPath) === 1) return { ok: true, name: 'yarn', version: onPath, binDir: null, source: 'path' };
    return provide('yarn', YARN1_VERSION, onPath ? `Yarn ${onPath} on PATH is not Yarn 1` : undefined, options);
}

/**
 * Launchers in binDir for the tools Ruckus installed, so a process that only looks at PATH (Renovate) finds
 * them; launchers of tools that are now taken from PATH (or are not needed) are removed.
 */
export function writeToolLaunchers(binDir: string, tools: ToolResolution[]): void {
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ['pnpm', 'yarn'] as const) {
        const tool = tools.find(t => t.name === name);
        const target = tool?.ok ? tool.binDir : null;
        const sh = path.join(binDir, name);
        const cmd = path.join(binDir, `${name}.cmd`);
        if (!target) {
            fs.rmSync(sh, { force: true });
            fs.rmSync(cmd, { force: true });
            continue;
        }
        fs.writeFileSync(sh, `#!/bin/sh\nexec "${path.join(target, name).replace(/\\/g, '/')}" "$@"\n`, { mode: 0o755 });
        fs.chmodSync(sh, 0o755);
        fs.writeFileSync(cmd, `@"${path.join(target, `${name}.cmd`)}" %*\r\n`);
    }
}

/** 'pnpm 10.34.10 (installed by Ruckus to .ruckus/pnpm/10.34.10; lockfile 9.0)' */
export function describeTool(tool: Extract<ToolResolution, { ok: true }>, cwd = process.cwd()): string {
    const why = tool.reason ? `; ${tool.reason}` : '';
    if (tool.source === 'path') return `${tool.version} (on PATH${why})`;
    const location = path.dirname(path.dirname(tool.binDir!));
    const relative = path.relative(cwd, location);
    const where = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : location;
    return `${tool.version} (${tool.source === 'installed' ? 'installed by Ruckus to' : 'from'} ${where}${why})`;
}
