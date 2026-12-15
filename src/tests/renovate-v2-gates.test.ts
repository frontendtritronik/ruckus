import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENOVATE_GIT_AUTHOR, effectiveGitAuthor, gitAuthorEmail, parseRenovateSettings } from '../core/config';
import { buildRenovateConfig } from '../core/renovate';
import { compareTrivyReports, cveStatusDescription, renderCveMarkdown } from '../core/renovate/security/cve-delta';
import { parseTrivyVersion, trivyScanArgs } from '../core/renovate/security/trivy';
import { NEEDS_REVIEW_LABEL, decideCandidate, ImpactGateResult, ValidationGateResult } from '../core/renovate/reporting/status-policy';
import { CommitStatus, createProviderClient, ProviderClient, PullRequestInfo } from '../core/providers/client';
import { openPrsForEditedBranches } from '../core/renovate/edited-branches';

const SETTINGS = { cron: '59 23 * * *', branchLimit: 10, prHourlyLimit: 2 };

describe('Renovate bot identity (gitAuthor)', () => {
    it('uses the Ruckus bot identity by default', () => {
        expect(buildRenovateConfig(SETTINGS).gitAuthor).toBe(DEFAULT_RENOVATE_GIT_AUTHOR);
        expect(gitAuthorEmail(DEFAULT_RENOVATE_GIT_AUTHOR)).toBe('renovate-bot@ruckus.local');
    });

    it('accepts a valid override and rejects an invalid one', () => {
        const ok = parseRenovateSettings({ ...SETTINGS, gitAuthor: 'Company Bot <Bot@Company.example>' });
        expect(ok.settings && effectiveGitAuthor(ok.settings)).toBe('Company Bot <Bot@Company.example>');
        expect(gitAuthorEmail('Company Bot <Bot@Company.example>')).toBe('bot@company.example');

        const bad = parseRenovateSettings({ ...SETTINGS, gitAuthor: 'no-email' });
        expect(bad.settings?.gitAuthor).toBeUndefined();
        expect(bad.problems[0]).toContain('gitAuthor');
    });
});

const vuln = (id: string, pkg: string, severity: string, extra: Record<string, string> = {}) =>
    ({ VulnerabilityID: id, PkgName: pkg, Severity: severity, InstalledVersion: '1.0.0', FixedVersion: '1.0.1', Status: 'fixed', ...extra });
const report = (...vulns: object[]) => ({ Results: [{ Target: 'package-lock.json', Vulnerabilities: vulns }] });

describe('CVE delta', () => {
    it('blocks only on a new HIGH or CRITICAL finding', () => {
        const c = compareTrivyReports(report(vuln('CVE-1', 'a', 'HIGH')), report(vuln('CVE-1', 'a', 'HIGH'), vuln('CVE-2', 'b', 'CRITICAL'), vuln('CVE-3', 'c', 'LOW')));
        expect(c.status).toBe('BLOCKED');
        expect(c.blocking.map(f => f.id)).toEqual(['CVE-2']);
        expect(c.new.map(f => f.id)).toEqual(['CVE-2', 'CVE-3']);
        expect(c.remaining.map(f => f.id)).toEqual(['CVE-1']);
        expect(cveStatusDescription(c)).toContain('1 new HIGH/CRITICAL');
    });

    it('passes when only LOW/MEDIUM findings are new, and counts fixed ones', () => {
        const c = compareTrivyReports(report(vuln('CVE-1', 'a', 'CRITICAL')), report(vuln('CVE-4', 'd', 'MEDIUM')));
        expect(c.status).toBe('PASSED');
        expect(c.fixed.map(f => f.id)).toEqual(['CVE-1']);
        expect(renderCveMarkdown(c)).toContain('## Fixed by this update');
    });

    it('blocks a remaining finding that became HIGH, and reports changes', () => {
        const c = compareTrivyReports(report(vuln('CVE-5', 'e', 'MEDIUM')), report(vuln('CVE-5', 'e', 'HIGH', { InstalledVersion: '1.1.0' })));
        expect(c.status).toBe('BLOCKED');
        expect(c.changed[0]!.fields).toEqual(['severity', 'installedVersion']);
    });

    it('includes unfixed vulnerabilities', () => {
        const c = compareTrivyReports(report(), report(vuln('CVE-6', 'f', 'HIGH', { FixedVersion: '', Status: 'affected' })));
        expect(c.status).toBe('BLOCKED');
    });

    it('merges one CVE in one package installed at several versions', () => {
        const c = compareTrivyReports(report(), report(vuln('CVE-7', 'g', 'LOW', { InstalledVersion: '2.0.0' }), vuln('CVE-7', 'g', 'LOW')));
        expect(c.new).toHaveLength(1);
        expect(c.new[0]!.installedVersion).toBe('1.0.0, 2.0.0');
    });

    it('treats an unreadable report as an error, never a pass', () => {
        const c = compareTrivyReports(report(), { Results: 'oops' });
        expect(c.status).toBe('ERROR');
        expect(cveStatusDescription(c)).toContain('Security scan failed');
        expect(compareTrivyReports(null, report()).status).toBe('ERROR');
    });

    it('accepts a report with no Results (nothing found)', () => {
        expect(compareTrivyReports({ SchemaVersion: 2 }, { SchemaVersion: 2 }).status).toBe('PASSED');
    });
});

describe('Trivy runner', () => {
    it('scans only dependency vulnerabilities, with identical arguments for both sides', () => {
        const args = trivyScanArgs({ directory: 'C:\\work dir\\base', outputFile: 'base.json' });
        expect(args.slice(0, 3)).toEqual(['fs', '--scanners', 'vuln']);
        expect(args).toContain('--exit-code');
        expect(args.at(-1)).toBe('C:\\work dir\\base');
    });

    it('parses JSON and text version output', () => {
        expect(parseTrivyVersion('{"Version":"0.61.0","VulnerabilityDB":{}}')).toBe('0.61.0');
        expect(parseTrivyVersion('Version: 0.58.2\nVulnerability DB:')).toBe('0.58.2');
        expect(parseTrivyVersion('garbage')).toBeNull();
    });
});

describe('result -> status -> PR mapping', () => {
    const cvePassed = compareTrivyReports(report(), report());
    const cveBlocked = compareTrivyReports(report(), report(vuln('CVE-9', 'x', 'HIGH')));
    const cveError = compareTrivyReports(report(), 'not json');
    const impact = (over: Partial<ImpactGateResult> = {}): ImpactGateResult => ({ statuses: ['NOT_OBSERVED'], majorUpdate: false, ...over });
    const passed: ValidationGateResult = { status: 'passed', ran: ['npm ci', 'npm run test', 'npm run build'] };
    const allGreen = (d: ReturnType<typeof decideCandidate>) => d.statuses.every(s => s.state === 'success');

    it('PASSED: all green, no label', () => {
        const d = decideCandidate(impact(), cvePassed, passed);
        expect(d.decision).toBe('PASSED');
        expect(allGreen(d)).toBe(true);
        expect(d.labels).toEqual([]);
    });

    it('MANUAL_REVIEW: green + needs-review (major or likely impact)', () => {
        for (const d of [decideCandidate(impact({ majorUpdate: true }), cvePassed, passed), decideCandidate(impact({ statuses: ['LIKELY_IMPACT'] }), cvePassed, passed)]) {
            expect(d.decision).toBe('MANUAL_REVIEW');
            expect(allGreen(d)).toBe(true);
            expect(d.labels).toEqual([NEEDS_REVIEW_LABEL]);
        }
    });

    it('UNKNOWN because evidence is missing: green + needs-review', () => {
        const d = decideCandidate(impact({ statuses: ['UNKNOWN'] }), cvePassed, passed);
        expect(d).toMatchObject({ decision: 'UNKNOWN', unknownReason: 'evidence-missing', labels: [NEEDS_REVIEW_LABEL] });
        expect(allGreen(d)).toBe(true);
    });

    it('UNKNOWN because a tool failed: red, so no PR', () => {
        for (const d of [
            decideCandidate(impact(), cveError, passed),
            decideCandidate(impact({ error: 'registry down' }), cvePassed, passed),
            decideCandidate(impact(), cvePassed, { status: 'error', error: 'npm missing' })
        ]) {
            expect(d).toMatchObject({ decision: 'UNKNOWN', unknownReason: 'tool-failure' });
            expect(allGreen(d)).toBe(false);
        }
    });

    it('BLOCKED: new HIGH CVE, failed validation or confirmed impact; wins over tool failures', () => {
        expect(decideCandidate(impact(), cveBlocked, passed).decision).toBe('BLOCKED');
        expect(decideCandidate(impact(), cvePassed, { status: 'failed', ran: ['npm ci', 'npm run test'], failedStep: 'npm run test' }).decision).toBe('BLOCKED');
        expect(decideCandidate(impact({ statuses: ['CONFIRMED_IMPACT'] }), cvePassed, passed).decision).toBe('BLOCKED');
        const both = decideCandidate(impact({ error: 'x' }), cveBlocked, passed);
        expect(both.decision).toBe('BLOCKED');
        expect(both.statuses.find(s => s.context === 'ruckus/cve-delta')?.state).toBe('failure');
    });
});

describe('provider client (mocked HTTP)', () => {
    const calls: { method: string; url: string; body?: any; headers: Record<string, string> }[] = [];
    afterEach(() => { calls.length = 0; vi.unstubAllGlobals(); });

    function mockFetch(responder: (method: string, url: string) => unknown) {
        vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
            const method = init?.method ?? 'GET';
            calls.push({ method, url, body: init?.body ? JSON.parse(init.body) : undefined, headers: init.headers });
            const payload = responder(method, url);
            return new Response(payload === undefined ? '' : JSON.stringify(payload), { status: method === 'POST' ? 201 : 200 });
        }));
    }

    it('GitLab: posts "failed" for failure, to the self-hosted API, with PRIVATE-TOKEN', async () => {
        mockFetch(() => ({}));
        const client = createProviderClient({ provider: 'gitlab', host: 'gitlab.company.example', repo: 'team/app', token: 't' });
        await client.setCommitStatus('abc', { context: 'ruckus/cve-delta', state: 'failure', description: 'x'.repeat(200) });
        expect(calls[0]!.url).toBe('https://gitlab.company.example/api/v4/projects/team%2Fapp/statuses/abc');
        expect(calls[0]!.body).toMatchObject({ state: 'failed', name: 'ruckus/cve-delta' });
        expect(calls[0]!.body.description.length).toBe(140);
        expect(calls[0]!.headers['PRIVATE-TOKEN']).toBe('t');
    });

    it('GitHub: reads the latest status per context and maps PR state', async () => {
        mockFetch((_m, url) => url.includes('/statuses')
            ? [{ context: 'ruckus/application', state: 'success' }, { context: 'ruckus/application', state: 'failure' }]
            : [{ number: 4, html_url: 'u', title: 't', state: 'closed', merged_at: null, head: { ref: 'renovate/a' }, base: { ref: 'dev' } }]);
        const client = createProviderClient({ provider: 'github', host: 'github.com', repo: 'o/r', token: 't' });
        expect(await client.getCommitStatuses('abc')).toEqual([{ context: 'ruckus/application', state: 'success', description: '' }]);
        expect(calls[0]!.url).toBe('https://api.github.com/repos/o/r/commits/abc/statuses?per_page=100&page=1');
        expect((await client.findPullRequest('renovate/a'))?.state).toBe('closed');
        expect(calls[1]!.url).toContain('head=o%3Arenovate%2Fa');
    });

    it('Gitea: creates a missing label before adding it by id', async () => {
        mockFetch((method, url) => {
            if (method === 'GET' && url.includes('/labels')) return [{ id: 1, name: 'other' }];
            if (method === 'POST' && url.endsWith('/repos/o/r/labels')) return { id: 7, name: 'needs-review' };
            return [];
        });
        const client = createProviderClient({ provider: 'gitea', host: 'gitea.company.example', repo: 'o/r', token: 't' });
        await client.addLabels(3, ['needs-review']);
        expect(calls.map(c => `${c.method} ${c.url.replace('https://gitea.company.example/api/v1', '')}`)).toEqual([
            'GET /repos/o/r/labels?limit=50&page=1',
            'POST /repos/o/r/labels',
            'POST /repos/o/r/issues/3/labels'
        ]);
        expect(calls[2]!.body).toEqual({ labels: [7] });
        expect(calls[0]!.headers['Authorization']).toBe('token t');
    });

    it('updates the earlier report comment instead of adding another', async () => {
        mockFetch((method) => method === 'GET' ? [{ id: 9, body: '<!-- ruckus-report -->\nold' }] : {});
        const client = createProviderClient({ provider: 'github', host: 'github.com', repo: 'o/r', token: 't' });
        await client.upsertComment(5, '<!-- ruckus-report -->', 'new');
        expect(calls[1]).toMatchObject({ method: 'PATCH', url: 'https://api.github.com/repos/o/r/issues/comments/9', body: { body: '<!-- ruckus-report -->\nnew' } });
    });

    it('rejects unsupported providers', () => {
        expect(() => createProviderClient({ provider: 'bitbucket', host: 'x', repo: 'a/b', token: 't' })).toThrow();
    });
});

describe('PRs for edited Renovate branches', () => {
    const BOT = 'renovate-bot@ruckus.local';
    const green: CommitStatus[] = ['ruckus/dependency-impact', 'ruckus/cve-delta', 'ruckus/application'].map(context => ({ context, state: 'success', description: '' }));

    type FakeBranch = { author: string; statuses: CommitStatus[]; pr?: PullRequestInfo['state'] };
    function fakeClient(branches: Record<string, FakeBranch>) {
        const branch = (key: string): FakeBranch => branches[key.replace('-sha0000', '')]!;
        const created: string[] = [];
        const client: ProviderClient = {
            provider: 'github',
            listBranches: async () => Object.keys(branches).map(name => ({ name, sha: `${name}-sha0000` })),
            getCommitAuthorEmail: async sha => branch(sha).author,
            getCommitStatuses: async sha => branch(sha).statuses,
            setCommitStatus: async () => {},
            findPullRequest: async name => { const pr = branch(name).pr; return pr ? { number: 1, url: '', title: '', headBranch: name, baseBranch: 'dev', state: pr } : null; },
            createPullRequest: async input => { created.push(input.headBranch); return { number: 2, url: 'u', title: input.title, headBranch: input.headBranch, baseBranch: input.baseBranch, state: 'open' }; },
            addLabels: async () => {},
            upsertComment: async () => {},
            findOpenIssue: async () => null,
            findComment: async () => null
        };
        return { client, created };
    }

    it('opens a PR only for a green branch with a developer commit and no PR history', async () => {
        const { client, created } = fakeClient({
            'renovate/fixed': { author: 'dev@company.example', statuses: green },
            'renovate/bot-only': { author: BOT, statuses: green },
            'renovate/still-red': { author: 'dev@company.example', statuses: green.map((s, i): CommitStatus => i === 2 ? { ...s, state: 'failure' } : s) },
            'renovate/has-pr': { author: 'dev@company.example', statuses: green, pr: 'open' },
            'renovate/closed-by-team': { author: 'dev@company.example', statuses: green, pr: 'closed' }
        });
        const outcomes = await openPrsForEditedBranches(client, { baseBranch: 'dev', branchPrefix: 'renovate/', botEmail: BOT });
        expect(created).toEqual(['renovate/fixed']);
        expect(outcomes.map(o => o.action === 'skipped' ? o.reason : o.action)).toEqual(['opened', 'not-edited', 'not-green', 'has-pr', 'pr-closed']);
    });

    it('opens nothing in dry run', async () => {
        const { client, created } = fakeClient({ 'renovate/fixed': { author: 'dev@company.example', statuses: green } });
        const outcomes = await openPrsForEditedBranches(client, { baseBranch: 'dev', branchPrefix: 'renovate/', botEmail: BOT, dryRun: true });
        expect(created).toEqual([]);
        expect(outcomes[0]!.action).toBe('would-open');
    });
});
