/**
 * Support for 'ruckus renovate check', the pipeline run on a developer machine: where its files go, and
 * whether another run (usually the Jenkins job) is checking the same branches right now.
 */
import * as os from 'os';
import * as path from 'path';
import { ProviderClient } from '../../providers/client';
import { STATUS_CONTEXT } from '../reporting/status-policy';
import { RENOVATE_BRANCH_PREFIX, safeName } from './workspace';

/** Per-user cache folder: %LOCALAPPDATA%\ruckus, ~/Library/Caches/ruckus or ~/.cache/ruckus (RUCKUS_CACHE_DIR wins) */
export function ruckusCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
    if (env.RUCKUS_CACHE_DIR) return path.resolve(env.RUCKUS_CACHE_DIR);
    if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ruckus');
    if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ruckus');
    return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'ruckus');
}

export interface LocalRunPaths {
    /** Trivy and its database, shared by every repository */
    tools: string;
    /** Ruckus' clone and scratch files for this repository */
    work: string;
    reports: string;
}

/** Nothing is written into the project: a clone, Trivy (~180 MB) and its database (~1.9 GB) don't belong there */
export function localRunPaths(host: string, repo: string, cacheDir = ruckusCacheDir()): LocalRunPaths {
    const work = path.join(cacheDir, 'repos', safeName(`${host}-${repo}`));
    return { tools: path.join(cacheDir, 'tools'), work, reports: path.join(work, 'reports') };
}

export interface ActiveRun {
    branch: string;
    /** Minutes since a check was marked as running */
    minutes: number;
}

const CHECK_CONTEXTS = new Set<string>(Object.values(STATUS_CONTEXT));

/**
 * Renovate branches whose checks another run marked 'pending' less than 'windowMinutes' ago. Two runs at once
 * would post conflicting statuses and both push with Renovate. Older 'pending' statuses are left over from an
 * interrupted run and don't count.
 */
export async function findActiveRuns(client: ProviderClient, options: { only?: string[]; windowMinutes?: number; now?: Date } = {}): Promise<ActiveRun[]> {
    const windowMs = (options.windowMinutes ?? 30) * 60_000;
    const now = (options.now ?? new Date()).getTime();
    const branches = (await client.listBranches(RENOVATE_BRANCH_PREFIX)).filter(b => !options.only?.length || options.only.includes(b.name));
    const active: ActiveRun[] = [];
    for (const branch of branches) {
        let newest: number | null = null;
        try {
            for (const status of await client.getCommitStatuses(branch.sha)) {
                if (!CHECK_CONTEXTS.has(status.context) || status.state !== 'pending' || !status.updatedAt) continue;
                const time = Date.parse(status.updatedAt);
                if (Number.isFinite(time) && now - time < windowMs) newest = Math.max(newest ?? time, time);
            }
        } catch {
            // Unreadable statuses: the checks of that branch will say so
        }
        if (newest !== null) active.push({ branch: branch.name, minutes: Math.max(0, Math.round((now - newest) / 60_000)) });
    }
    return active;
}
