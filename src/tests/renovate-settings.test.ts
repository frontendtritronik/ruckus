import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BRANCH_LIMIT, DEFAULT_PR_HOURLY_LIMIT, loadConfig, parseRenovateSettings, updateConfig } from '../core/config';
import { apiBaseUrl, renovateEndpoint } from '../core/providers/api-base';
import { RENOVATE_PACKAGE, buildRenovateConfig, buildRenovateEnv, nodeVersionError } from '../core/renovate';
import { cronFrequencyWarning, runsPerDay } from '../core/renovate/cron';
import { JENKINS_TOKEN_CREDENTIAL, generateJenkinsfile } from '../core/automate';

const SETTINGS = { cron: '59 23 * * *', branchLimit: 10, prHourlyLimit: 2 };

describe('renovate settings in ruckus.json', () => {
    let cwd: string;
    let dir: string;

    beforeEach(() => {
        cwd = process.cwd();
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-renovate-settings-'));
        process.chdir(dir);
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    const writeConfig = (value: unknown) => fs.writeFileSync(path.join(dir, 'ruckus.json'), JSON.stringify(value, null, 2));
    const readConfig = () => JSON.parse(fs.readFileSync(path.join(dir, 'ruckus.json'), 'utf-8'));

    it('loads a v1 block with autoPr/autoMerge, ignoring those keys and filling default limits', () => {
        writeConfig({ renovate: { autoPr: true, autoMerge: false, cron: '30 * * * *' } });
        expect(loadConfig().renovate).toEqual({ cron: '30 * * * *', branchLimit: DEFAULT_BRANCH_LIMIT, prHourlyLimit: DEFAULT_PR_HOURLY_LIMIT });
    });

    it('rejects a block without cron', () => {
        writeConfig({ renovate: { branchLimit: 5 } });
        expect(loadConfig().renovate).toBeUndefined();
    });

    it('keeps valid limits and replaces invalid ones with defaults', () => {
        expect(parseRenovateSettings({ cron: '0 1 * * *', branchLimit: 4, prHourlyLimit: 1 }).settings)
            .toEqual({ cron: '0 1 * * *', branchLimit: 4, prHourlyLimit: 1 });

        const { settings, problems } = parseRenovateSettings({ cron: '0 1 * * *', branchLimit: 0, prHourlyLimit: 1.5 });
        expect(settings).toEqual({ cron: '0 1 * * *', branchLimit: DEFAULT_BRANCH_LIMIT, prHourlyLimit: DEFAULT_PR_HOURLY_LIMIT });
        expect(problems).toHaveLength(2);
    });

    it('init-style save drops autoPr/autoMerge but keeps unrelated keys', () => {
        writeConfig({ naming: 'kebab-case', rules: { 'folder-naming-kebab-case': 'error' }, renovate: { autoPr: true, autoMerge: true, cron: '30 * * * *' } });
        updateConfig({ renovate: { cron: '0 2 * * *', branchLimit: 8, prHourlyLimit: 3 } });

        const saved = readConfig();
        expect(saved.renovate).toEqual({ cron: '0 2 * * *', branchLimit: 8, prHourlyLimit: 3 });
        expect(saved.naming).toBe('kebab-case');
        expect(saved.rules).toEqual({ 'folder-naming-kebab-case': 'error' });
    });
});

describe('provider API addresses', () => {
    it('builds hosted and self-hosted API bases', () => {
        expect(apiBaseUrl('github', 'github.com')).toBe('https://api.github.com');
        expect(apiBaseUrl('github', 'git.company.local')).toBe('https://git.company.local/api/v3');
        expect(apiBaseUrl('gitlab', 'gitlab.com')).toBe('https://gitlab.com/api/v4');
        expect(apiBaseUrl('gitlab', 'gitlab.company.local:8443')).toBe('https://gitlab.company.local:8443/api/v4');
        expect(apiBaseUrl('gitea', 'gitea.company.local')).toBe('https://gitea.company.local/api/v1');
        expect(() => apiBaseUrl('bitbucket', 'bitbucket.org')).toThrow(/Unsupported provider/);
    });

    it('sets RENOVATE_ENDPOINT for everything except github.com', () => {
        expect(renovateEndpoint('github', 'github.com')).toBeNull();
        expect(renovateEndpoint('github', 'git.company.local')).toBe('https://git.company.local/api/v3/');
        expect(renovateEndpoint('gitlab', 'gitlab.company.local')).toBe('https://gitlab.company.local/api/v4/');
        expect(renovateEndpoint('gitea', 'gitea.company.local')).toBe('https://gitea.company.local/api/v1');
    });
});

describe('Renovate config and environment', () => {
    it('never automerges, opens PRs immediately by default and applies the limits', () => {
        const config = buildRenovateConfig({ cron: '0 1 * * *', branchLimit: 7, prHourlyLimit: 3 });
        expect(config).toMatchObject({
            automerge: false,
            prCreation: 'immediate',
            branchConcurrentLimit: 7,
            prConcurrentLimit: 7,
            prHourlyLimit: 3
        });
        expect(buildRenovateConfig(SETTINGS, 'status-success').prCreation).toBe('status-success');
    });

    it('points Renovate at a self-hosted GitLab (v1 left it on gitlab.com)', () => {
        const env = buildRenovateEnv({ provider: 'gitlab', host: 'gitlab.company.local', baseBranch: 'dev', settings: SETTINGS });
        expect(env.RENOVATE_ENDPOINT).toBe('https://gitlab.company.local/api/v4/');
        expect(env.RENOVATE_BASE_BRANCH_PATTERNS).toBe('["dev"]');
    });

    it('leaves RENOVATE_ENDPOINT unset for github.com', () => {
        const env = buildRenovateEnv({ provider: 'github', host: 'github.com', baseBranch: 'dev', settings: SETTINGS });
        expect(env.RENOVATE_ENDPOINT).toBeUndefined();
    });

    it('pins the Renovate version', () => {
        expect(RENOVATE_PACKAGE).toMatch(/^renovate@\d+\.\d+\.\d+$/);
    });

    it('checks the full Node.js version, not only the major', () => {
        expect(nodeVersionError('24.22.3')).toBeNull();
        expect(nodeVersionError('24.30.0')).toBeNull();
        expect(nodeVersionError('26.13.1')).toBeNull();
        expect(nodeVersionError('24.10.0')).toMatch(/needs Node\.js 24\.22\.3/);
        expect(nodeVersionError('20.18.0')).toMatch(/needs Node\.js/);
    });
});

describe('cron frequency warning', () => {
    it('counts runs per day', () => {
        expect(runsPerDay('59 23 * * *')).toBe(1);
        expect(runsPerDay('30 * * * *')).toBe(24);
        expect(runsPerDay('0 */6 * * *')).toBe(4);
        expect(runsPerDay('0 */2 * * *')).toBe(12);
        expect(runsPerDay('0,30 9-17 * * 1-5')).toBe(18);
        expect(runsPerDay('H H(0-6) * * *')).toBe(1);
        expect(runsPerDay('@hourly')).toBe(24);
        expect(runsPerDay('@daily')).toBe(1);
        expect(runsPerDay('not a cron')).toBeNull();
    });

    it('warns only above four runs a day', () => {
        expect(cronFrequencyWarning('59 23 * * *')).toBeNull();
        expect(cronFrequencyWarning('0 */6 * * *')).toBeNull();
        expect(cronFrequencyWarning('30 * * * *')).toMatch(/about 24 times a day/);
    });
});

describe('generated Jenkinsfile', () => {
    it('uses the pinned Renovate and the provider credential', () => {
        const file = generateJenkinsfile('gitlab', 'group/project', 'gitlab.com', 'dev', SETTINGS);
        expect(file).toContain(`credentials('${JENKINS_TOKEN_CREDENTIAL}')`);
        expect(file).toContain(`npx --yes ${RENOVATE_PACKAGE} group/project`);
        expect(file).not.toContain('renovate@latest');
        expect(file).toContain("cron('TZ=Asia/Jakarta\\n59 23 * * *')");
    });

    it('embeds the branch limits and automerge off in RENOVATE_CONFIG', () => {
        const file = generateJenkinsfile('github', 'owner/repo', 'github.com', 'dev', { cron: '0 1 * * *', branchLimit: 5, prHourlyLimit: 1 });
        const line = file.split('\n').find(l => l.includes('RENOVATE_CONFIG ='))!;
        const json = JSON.parse(line.slice(line.indexOf("'") + 1, line.lastIndexOf("'")));
        expect(json).toMatchObject({ automerge: false, branchConcurrentLimit: 5, prConcurrentLimit: 5, prHourlyLimit: 1 });
    });
});
