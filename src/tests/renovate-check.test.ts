import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CheckDeps, CheckTarget, checkRenovateEnv, parseCheckArgs, runCheck } from '../cli/commands/renovate-check';
import { PipelineCliArgs } from '../cli/commands/renovate-pipeline';
import { BranchInfo, CommitStatus, ProviderClient } from '../core/providers/client';
import { findActiveRuns, localRunPaths, ruckusCacheDir } from '../core/renovate/pipeline/local-run';
import { checkProjectAt } from '../core/renovate/pipeline/project-checks';

const TARGET: CheckTarget = { provider: 'gitea', host: 'git.example.com', repo: 'team/web', repoUrl: 'https://git.example.com/team/web', token: 'secret-token', baseBranch: 'dev' };
const SETTINGS = { cron: '59 23 * * *', branchLimit: 10, prHourlyLimit: 2 };

class StatusClient {
    branches: BranchInfo[] = [];
    statuses = new Map<string, CommitStatus[]>();
    async listBranches(prefix: string) { return this.branches.filter(b => b.name.startsWith(prefix)); }
    async getCommitStatuses(sha: string) { return this.statuses.get(sha) ?? []; }
}

/** Fake steps that record the order and arguments, like a Jenkins stage view */
function fakeDeps(root: string, overrides: Partial<Omit<CheckDeps, 'client'>> & { statusClient?: StatusClient; prepareCode?: number; renovateCodes?: number[] } = {}) {
    const calls: string[] = [];
    const args: Record<string, PipelineCliArgs> = {};
    const envs: NodeJS.ProcessEnv[] = [];
    const { statusClient, prepareCode, renovateCodes: codes, ...rest } = overrides;
    const client = statusClient ?? new StatusClient();
    const renovateCodes = [...(codes ?? [])];
    const deps: CheckDeps = {
        resolveTarget: async () => TARGET,
        settings: () => SETTINGS,
        client: () => client as unknown as ProviderClient,
        project: () => ({ rows: [{ level: 'info', name: 'Project', detail: 'npm (package-lock.json)' }], project: null }),
        renovate: (repo, env) => { calls.push(`renovate ${repo}`); envs.push(env); return renovateCodes.shift() ?? 0; },
        prepare: async (a, o) => { calls.push(`prepare ${o?.project?.rows.length ?? 0} row(s)`); args.prepare = a; return prepareCode ?? 0; },
        validate: async a => { calls.push(`validate ${a.branches.join(',') || 'all'}`); args.validate = a; return 0; },
        publish: async a => { calls.push('publish'); args.publish = a; return 0; },
        cacheDir: root,
        log: () => {},
        ...rest
    };
    return { deps, calls, args, envs, client };
}

describe('ruckus renovate check', () => {
    let root: string;
    beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-check-')); });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('parses --branch, --dry-run and --force', () => {
        expect(parseCheckArgs([])).toEqual({ dryRun: false, force: false });
        expect(parseCheckArgs(['--branch', ' renovate/axios-1.x ', '--dry-run', '--force'])).toEqual({ branch: 'renovate/axios-1.x', dryRun: true, force: true });
        expect(() => parseCheckArgs(['--branch', 'axios-1.x'])).toThrow(/not a Renovate branch name/);
        expect(() => parseCheckArgs(['--branch', 'renovate/a', '--branch', 'renovate/b'])).toThrow(/One --branch per run/);
        expect(() => parseCheckArgs(['--branch'])).toThrow(/needs a value/);
        expect(() => parseCheckArgs(['--revalidate'])).toThrow(/Unknown option/);
    });

    it('runs the stages of the Jenkins job in order, with the files in the cache folder', async () => {
        const { deps, calls, args, envs } = fakeDeps(root);
        const { exitCode } = await runCheck({ dryRun: false, force: false }, deps);
        expect(exitCode).toBe(0);
        expect(calls).toEqual(['prepare 1 row(s)', 'renovate team/web', 'validate all', 'renovate team/web', 'publish']);

        const paths = localRunPaths(TARGET.host, TARGET.repo, root);
        expect(args.validate).toMatchObject({ local: true, dryRun: false, base: 'dev', provider: 'gitea', repoUrl: TARGET.repoUrl, work: paths.work, reports: paths.reports, tools: paths.tools });
        expect(paths.work.startsWith(root)).toBe(true);
        expect(args.publish).toEqual(args.validate);

        // Renovate opens PRs only for green branches, and writes its debug log to a file per pass
        for (const env of envs) {
            expect(JSON.parse(env.RENOVATE_CONFIG!).prCreation).toBe('status-success');
            expect(env).toMatchObject({ RENOVATE_TOKEN: 'secret-token', RENOVATE_PLATFORM: 'gitea', LOG_LEVEL: 'info', LOG_FILE_LEVEL: 'debug' });
            expect(env.RENOVATE_DRY_RUN).toBeUndefined();
        }
        expect(envs.map(e => path.basename(e.LOG_FILE!))).toEqual(['renovate-update-branches.log', 'renovate-open-prs.log']);
    });

    it('checks one branch without updating branches first, like RECHECK_BRANCH', async () => {
        const { deps, calls } = fakeDeps(root);
        await runCheck({ branch: 'renovate/axios-1.x', dryRun: false, force: false }, deps);
        expect(calls).toEqual(['prepare 1 row(s)', 'validate renovate/axios-1.x', 'renovate team/web', 'publish']);
    });

    it('changes nothing in a dry run', async () => {
        const busy = new StatusClient();
        busy.branches = [{ name: 'renovate/a', sha: 'a1' }];
        busy.statuses.set('a1', [{ context: 'ruckus/cve-delta', state: 'pending', description: '', updatedAt: new Date().toISOString() }]);
        const { deps, calls, args, envs } = fakeDeps(root, { statusClient: busy });
        // A dry run pushes and posts nothing, so another run in progress doesn't stop it
        expect((await runCheck({ dryRun: true, force: false }, deps)).exitCode).toBe(0);
        expect(calls).toHaveLength(5);
        expect(args.validate!.dryRun).toBe(true);
        expect(envs.every(e => e.RENOVATE_DRY_RUN === 'full')).toBe(true);
    });

    it('stops when another run is checking the branches, unless --force', async () => {
        const client = new StatusClient();
        client.branches = [{ name: 'renovate/a', sha: 'a1' }, { name: 'renovate/b', sha: 'b1' }, { name: 'feature/x', sha: 'f1' }];
        const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
        client.statuses.set('a1', [{ context: 'ruckus/application', state: 'pending', description: 'Running install, test and buildâ€¦', updatedAt: minutesAgo(4) }]);
        client.statuses.set('b1', [{ context: 'ruckus/application', state: 'pending', description: '', updatedAt: minutesAgo(180) }]);

        const blocked = fakeDeps(root, { statusClient: client });
        expect((await runCheck({ dryRun: false, force: false }, blocked.deps)).exitCode).toBe(1);
        expect(blocked.calls).toEqual(['prepare 1 row(s)']);

        const forced = fakeDeps(root, { statusClient: client });
        expect((await runCheck({ dryRun: false, force: true }, forced.deps)).exitCode).toBe(0);
        expect(forced.calls).toHaveLength(5);

        // Only the branch being re-checked counts; a 3-hour-old pending is a leftover
        expect(await findActiveRuns(client as unknown as ProviderClient)).toEqual([{ branch: 'renovate/a', minutes: 4 }]);
        expect(await findActiveRuns(client as unknown as ProviderClient, { only: ['renovate/b'] })).toEqual([]);
        const other = new StatusClient();
        other.branches = [{ name: 'renovate/c', sha: 'c1' }];
        other.statuses.set('c1', [{ context: 'ci/build', state: 'pending', description: '', updatedAt: minutesAgo(1) }]);
        expect(await findActiveRuns(other as unknown as ProviderClient)).toEqual([]);
    });

    it('stops at the first failing stage, like a failed Jenkins stage', async () => {
        const prepare = fakeDeps(root, { prepareCode: 1 });
        expect((await runCheck({ dryRun: false, force: false }, prepare.deps)).exitCode).toBe(1);
        expect(prepare.calls).toEqual(['prepare 1 row(s)']);

        const renovate = fakeDeps(root, { renovateCodes: [1] });
        expect((await runCheck({ dryRun: false, force: false }, renovate.deps)).exitCode).toBe(1);
        expect(renovate.calls).toEqual(['prepare 1 row(s)', 'renovate team/web']);

        const validate = fakeDeps(root);
        validate.deps.validate = async () => 1;
        expect((await runCheck({ dryRun: false, force: false }, validate.deps)).exitCode).toBe(1);
        expect(validate.calls).toEqual(['prepare 1 row(s)', 'renovate team/web']);
    });

    it('passes the release-notes token only where the Renovate token cannot read github.com', () => {
        const options = { dryRun: false, logFile: 'r.log' };
        const env = { GITHUB_TOKEN: 'gh', RENOVATE_DRY_RUN: 'full', PATH: '/bin' };
        expect(checkRenovateEnv(TARGET, SETTINGS, options, env)).toMatchObject({ RENOVATE_GITHUB_COM_TOKEN: 'gh', PATH: '/bin' });
        // An inherited dry-run setting must not turn a real run into a dry run
        expect(checkRenovateEnv(TARGET, SETTINGS, options, env).RENOVATE_DRY_RUN).toBeUndefined();
        const onGitHub = { ...TARGET, provider: 'github' as const, host: 'github.com' };
        expect(checkRenovateEnv(onGitHub, SETTINGS, options, { GITHUB_TOKEN: 'gh' }).RENOVATE_GITHUB_COM_TOKEN).toBeUndefined();
    });

    it('keeps its files in the per-user cache folder', () => {
        expect(ruckusCacheDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u')).toBe(path.join('C:\\Users\\u\\AppData\\Local', 'ruckus'));
        expect(ruckusCacheDir({}, 'linux', '/home/u')).toBe(path.join('/home/u', '.cache', 'ruckus'));
        expect(ruckusCacheDir({ XDG_CACHE_HOME: '/xdg' }, 'linux', '/home/u')).toBe(path.join('/xdg', 'ruckus'));
        expect(ruckusCacheDir({}, 'darwin', '/Users/u')).toBe(path.join('/Users/u', 'Library', 'Caches', 'ruckus'));
        expect(ruckusCacheDir({ RUCKUS_CACHE_DIR: root }, 'win32', 'x')).toBe(path.resolve(root));
        const paths = localRunPaths('github.com', 'org/app', '/cache');
        expect(paths).toEqual({ tools: path.join('/cache', 'tools'), work: path.join('/cache', 'repos', 'github.com-org-app'), reports: path.join('/cache', 'repos', 'github.com-org-app', 'reports') });
    });

    it('reads the project checks from a clone without a checkout', () => {
        const remote = path.join(root, 'project');
        fs.mkdirSync(remote);
        const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf-8' });
        git(remote, 'init', '-q', '-b', 'dev');
        git(remote, 'config', 'user.email', 't@example.invalid');
        git(remote, 'config', 'user.name', 't');
        fs.writeFileSync(path.join(remote, 'package.json'), JSON.stringify({ name: 'web' }));
        fs.writeFileSync(path.join(remote, 'yarn.lock'), '# yarn lockfile v1\n\n\n"tool@git+ssh://git@git.example.com/team/tool.git":\n  version "1.0.0"\n  resolved "git+ssh://git@git.example.com/team/tool.git#abc"\n');
        git(remote, 'add', '-A');
        git(remote, 'commit', '-qm', 'yarn');
        const clone = path.join(root, 'clone');
        git(root, 'clone', '-q', '--no-checkout', remote, clone);
        expect(fs.existsSync(path.join(clone, 'package.json'))).toBe(false);
        const rows = checkProjectAt(clone, 'origin/dev');
        expect(rows[0]).toEqual({ level: 'info', name: 'Project', detail: 'Yarn v1 (yarn.lock)' });
        expect(rows[1]!.detail).toContain('tool (git+ssh://git@git.example.com/team/tool.git, in yarn.lock)');
    });
});
