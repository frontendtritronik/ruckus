import { describe, expect, it } from 'vitest';
import { findSymbolUsages, scriptBlocks } from '../core/renovate/impact/symbol-usage';
import { breakingItems, extractApis, findMigrationLink, parseChangelog, sanitizeNote } from '../core/renovate/release/changelog';
import { GitHubReleaseSource, parseBlobLink, parseGitHubRepo } from '../core/renovate/release/github-releases';
import { collectReleaseEvidence, inRange, tagVersion } from '../core/renovate/release/release-evidence';
import { applyValidationOutcome, assessDependency, ImpactReport, impactFindings, toImpactGateResult } from '../core/renovate/impact/impact-report';
import { decideCandidate } from '../core/renovate/reporting/status-policy';
import { compareTrivyReports } from '../core/renovate/security/cve-delta';

describe('symbol usage (TypeScript AST)', () => {
    const file = (name: string, text: string) => ({ file: name, text });

    it('finds named, aliased, default, namespace and require bindings and how they are used', () => {
        const usages = findSymbolUsages([
            file('src/a.tsx', [
                "import { create, Link as RouterLink } from 'lib';",
                "import lib, * as ns from 'lib/sub';",
                'const client = create({});',
                'export const C = () => <RouterLink to="/" />;',
                'lib.get(1); ns.post();',
                'type T = ReturnType<typeof create>;'
            ].join('\n')),
            file('src/b.js', "const { other: renamed } = require('lib');\nrenamed();\nconst x = require('unrelated');")
        ], ['lib']);
        const by = (symbol: string) => usages.filter(u => u.symbol === symbol).map(u => `${u.file}:${u.line}:${u.column}:${u.kind}`);
        expect(by('create')).toEqual(['src/a.tsx:1:10:import', 'src/a.tsx:3:16:call', 'src/a.tsx:6:28:type']);
        expect(by('Link')).toEqual(['src/a.tsx:1:18:import', 'src/a.tsx:4:25:jsx']);
        expect(by('get')).toEqual(['src/a.tsx:5:1:call']);
        expect(by('post')).toEqual(['src/a.tsx:5:13:call']);
        expect(by('other')).toEqual(['src/b.js:1:9:import', 'src/b.js:2:1:call']);
        expect(usages.find(u => u.symbol === 'get')!.expression).toBe('lib.get');
    });

    it('reports type usage, counts @types packages, and ignores property names that look like imports', () => {
        const usages = findSymbolUsages([file('src/t.ts', "import type { FC } from 'react';\nconst a: FC = null!;\nconst o = { FC: 1 }; o.FC;")], ['@types/react']);
        expect(usages.map(u => `${u.line}:${u.kind}`)).toEqual(['1:import', '2:type']);
        expect(usages[0]!.package).toBe('@types/react');
    });

    it('reads the <script> blocks of .vue files with correct line numbers', () => {
        const vue = '<template>\n  <div/>\n</template>\n<script setup lang="ts">\nimport { ref } from "vue";\nconst a = ref(1);\n</script>\n';
        expect(scriptBlocks('x.vue', vue)[0]).toMatchObject({ lineOffset: 3, lang: 'ts' });
        expect(findSymbolUsages([file('src/X.vue', vue)], ['vue']).map(u => `${u.line}:${u.kind}`)).toEqual(['5:import', '6:call']);
    });
});

describe('changelog parsing', () => {
    const CHANGELOG = [
        '# `react-router`',
        '',
        '## v7.18.7',
        '',
        '### Patch Changes',
        '- Fix `navigate()` ([#15875](https://github.com/x/y/pull/15875))',
        '',
        '## [7.18.0](https://github.com/x/y/compare/a...b) (2026-01-01)',
        '',
        '### Major Changes',
        '- Removed `createRouter`',
        '  - Use `createBrowserRouter` instead',
        '```md',
        '## 1.0.0 inside a code block',
        '```',
        '## 7.17.0 - 2025-12-01',
        '- nothing'
    ].join('\n');

    it('splits by version headings in common formats, ignoring code blocks', () => {
        const sections = parseChangelog(CHANGELOG);
        expect(sections.map(s => s.version)).toEqual(['7.18.7', '7.18.0', '7.17.0']);
        expect(sections[0]!.anchor).toBe('v7187');
        expect(sections[1]!.text).toContain('createBrowserRouter');
    });

    it('strict mode needs a breaking heading or marker; nested bullets inherit it', () => {
        const items = breakingItems(parseChangelog(CHANGELOG)[1]!.text, 'strict');
        expect(items.map(i => i.apis)).toEqual([['createRouter'], ['createBrowserRouter']]);
        expect(breakingItems('### Patch Changes\n- Removed `oldThing`', 'strict')).toEqual([]);
        expect(breakingItems('- **BREAKING**: `init()` is async', 'strict')[0]!.apis).toEqual(['init']);
        expect(breakingItems('### ⚠️ Unstable Changes\n- BREAKING: `unstable_x` changed', 'strict')[0]!.apis).toEqual(['unstable_x']);
        expect(breakingItems('- ⚠️ This is a breaking change if you have already opted into the unstable version', 'strict')).toEqual([]);
    });

    it('loose mode adds removed/renamed entries, but not tooling scopes or vague PR titles', () => {
        const text = [
            '## What\'s Changed',
            '* fix(icons): renamed `archive-restore` to `archive-arrow-up` by @someone in https://github.com/o/r/pull/1',
            '* fix(docs): removed `old-page` by @someone in https://github.com/o/r/pull/2',
            '* fix(icons): remove bracket from square-letter-d.svg by @someone in https://github.com/o/r/pull/3',
            '* feat(core)!: new defaults by @someone in https://github.com/o/r/pull/4',
            '* chore(deps): bump x from 1 to 2',
            '- Removed brand icons, see our [statement](/brand) for details.'
        ].join('\n');
        const items = breakingItems(text, 'loose');
        expect(items.map(i => i.text)).toEqual([
            'fix(icons): renamed `archive-restore` to `archive-arrow-up` (https://github.com/o/r/pull/1)',
            'feat(core)!: new defaults (https://github.com/o/r/pull/4)',
            'Removed brand icons, see our statement for details.'
        ]);
        expect(items[0]!.apis).toEqual(['archive-restore', 'ArchiveRestore', 'archive-arrow-up', 'ArchiveArrowUp']);
    });

    it('extracts API names from code spans', () => {
        expect(extractApis('`create()` `<Link mask>` `axios.create` `new Client(opts)` `flip-*` `index.d.ts` `@scope/pkg` `true` `"loading"` `useState<T>`'))
            .toEqual(['create', 'Link', 'axios.create', 'Client', 'useState']);
    });

    it('makes notes safe to repost and finds migration guides', () => {
        expect(sanitizeNote('fix: x by @alice in https://github.com/o/r/pull/9')).toBe('fix: x (https://github.com/o/r/pull/9)');
        expect(sanitizeNote('Fixes #12, thanks @bob; see `@types/node` and @types/react')).toBe('Fixes `#12`, thanks `@bob`; see `@types/node` and `@types/react`');
        expect(findMigrationLink('See the [upgrade guide](https://lib.dev/v3) now')).toBe('https://lib.dev/v3');
    });
});

describe('GitHub release evidence (mocked HTTP)', () => {
    const repo = { owner: 'o', repo: 'r' };
    const release = (tag: string, body = '') => ({ tag_name: tag, name: tag, body, html_url: `https://github.com/o/r/releases/tag/${tag}` });

    function mockFetch(routes: Record<string, { status?: number; body: unknown; headers?: Record<string, string> }>) {
        const calls: string[] = [];
        const fetchImpl = (async (url: string) => {
            calls.push(url);
            const route = Object.entries(routes).find(([prefix]) => url.startsWith(prefix))?.[1];
            if (!route) return new Response('', { status: 404 });
            return new Response(typeof route.body === 'string' ? route.body : JSON.stringify(route.body), { status: route.status ?? 200, headers: route.headers });
        }) as unknown as typeof fetch;
        return { fetchImpl, calls };
    }

    it('parses repository links and tags', () => {
        expect(parseGitHubRepo('https://github.com/remix-run/react-router')).toEqual({ owner: 'remix-run', repo: 'react-router' });
        expect(parseGitHubRepo('https://gitlab.com/a/b')).toBeNull();
        expect(parseBlobLink('https://github.com/o/r/blob/v7/CHANGELOG.md#v7187', repo)).toEqual({ gitRef: 'v7', path: 'CHANGELOG.md' });
        expect(tagVersion('react-router@7.18.7', 'react-router')).toBe('7.18.7');
        expect(tagVersion('@react-router/dev@7.18.7', 'react-router')).toBeNull();
        expect(tagVersion('v1.2.3', 'anything')).toBe('1.2.3');
        expect(inRange('1.1.0', '1.0.0', '1.2.0')).toBe(true);
        expect(inRange('1.0.0', '1.0.0', '1.2.0')).toBe(false);
        expect(inRange('1.2.0-beta.1', '1.0.0', '1.2.0')).toBe(false);
    });

    it('stops paging once the old version is reached, and follows changelog links from thin releases', async () => {
        const page1 = Array.from({ length: 100 }, (_, i) => release(`lib@2.${99 - i}.0`, i === 0 ? 'See https://github.com/o/r/blob/v2/CHANGELOG.md#v2990' : ''));
        const { fetchImpl, calls } = mockFetch({
            'https://api.github.com/repos/o/r/releases?per_page=100&page=1': { body: page1 },
            'https://api.github.com/repos/o/r/releases?per_page=100&page=2': { body: [release('lib@1.9.0')] },
            'https://raw.githubusercontent.com/o/r/v2/CHANGELOG.md': { body: '## v2.99.0\n### Major Changes\n- Removed `oldApi`\n## v2.0.0\n- init' }
        });
        const source = new GitHubReleaseSource({ fetchImpl });
        const evidence = await collectReleaseEvidence({ source, packageName: 'lib', oldVersion: '2.50.0', newVersion: '2.99.0', repositoryUrl: 'https://github.com/o/r', mode: 'strict' });
        expect(calls).toEqual([
            'https://api.github.com/repos/o/r/releases?per_page=100&page=1',
            'https://raw.githubusercontent.com/o/r/v2/CHANGELOG.md'
        ]);
        expect(evidence.breakingChanges).toEqual([expect.objectContaining({ version: '2.99.0', apis: ['oldApi'], url: 'https://github.com/o/r/blob/v2/CHANGELOG.md#v2990' })]);
        expect(evidence.compareUrl).toBe('https://github.com/o/r/compare/lib@2.50.0...lib@2.99.0');
        expect(evidence.sources.filter(s => s.kind === 'release')).toHaveLength(49);
    });

    it('degrades to "not checked" on a rate limit or a non-GitHub repository, and stops calling GitHub', async () => {
        const { fetchImpl, calls } = mockFetch({
            'https://api.github.com/': { status: 403, body: { message: 'rate limit' }, headers: { 'x-ratelimit-remaining': '0' } }
        });
        const source = new GitHubReleaseSource({ fetchImpl });
        const first = await collectReleaseEvidence({ source, packageName: 'lib', oldVersion: '1.0.0', newVersion: '2.0.0', repositoryUrl: 'https://github.com/o/r', mode: 'loose' });
        expect(first.checked).toBe(false);
        expect(first.reason).toContain('60 requests per hour');
        await collectReleaseEvidence({ source, packageName: 'lib2', oldVersion: '1.0.0', newVersion: '2.0.0', repositoryUrl: 'https://github.com/o/other', mode: 'loose' });
        expect(calls).toHaveLength(1);
        expect((await collectReleaseEvidence({ source, packageName: 'x', oldVersion: '1.0.0', newVersion: '2.0.0', repositoryUrl: 'https://gitlab.com/a/b', mode: 'loose' })).reason)
            .toBe('The repository is not on github.com');
    });
});

describe('impact status with release evidence', () => {
    const change = { name: 'lib', dependencyType: 'production' as const, oldRange: '^1', newRange: '^2', oldVersion: '1.0.0', newVersion: '2.0.0', updateType: 'major' as const, semverBreaking: true };
    const use = (symbol: string, kind: 'call' | 'import' = 'call') => ({ package: 'lib', symbol, expression: symbol, file: 'src/a.ts', line: 3, column: 1, kind, snippet: `${symbol}()` });
    const evidence = (items: { apis: string[] }[]) => ({
        checked: true, sources: [{ version: '2.0.0', kind: 'release' as const, url: 'u' }], compareUrl: null, migrationUrl: null,
        breakingChanges: items.map((i, n) => ({ text: `change ${n}`, apis: i.apis, version: '2.0.0', url: 'u' }))
    });
    const assess = (release: ReturnType<typeof evidence>, usages = [use('create', 'import'), use('create'), use('other')]) =>
        assessDependency({ change, signals: [], references: [], usages, release, registryError: null, repositoryUrl: null });

    it('LIKELY when a breaking change names a used API, with the affected code', () => {
        const d = assess(evidence([{ apis: ['lib.create'] }, { apis: ['unused'] }]));
        expect(d).toMatchObject({ status: 'LIKELY_IMPACT', confidence: 'high', affectedApis: ['create'] });
        expect(d.codeReferences.map(u => u.kind)).toEqual(['call']);
        expect(impactFindings([d])[0]).toMatchObject({ type: 'BREAKING_CHANGE', affectedApis: ['create'], upstreamEvidence: [{ title: 'change 0', url: 'u' }] });
    });

    it('NOT_OBSERVED when every breaking change names APIs and none is used; POTENTIAL when one names none', () => {
        expect(assess(evidence([{ apis: ['unused'] }])).status).toBe('NOT_OBSERVED');
        expect(assess(evidence([{ apis: ['unused'] }, { apis: [] }])).status).toBe('POTENTIAL_IMPACT');
        expect(assess(evidence([])).status).toBe('POTENTIAL_IMPACT');
    });

    it('a failed validation turns LIKELY into CONFIRMED, which blocks', () => {
        const d = assess(evidence([{ apis: ['create'] }]));
        const report = { dependencies: [d], semverBreaking: true, overall: 'LIKELY_IMPACT' } as unknown as ImpactReport;
        const failed = applyValidationOutcome(report, 'failed');
        expect(failed.overall).toBe('CONFIRMED_IMPACT');
        expect(applyValidationOutcome(report, 'passed').overall).toBe('LIKELY_IMPACT');
        const cve = compareTrivyReports({}, {});
        expect(decideCandidate(toImpactGateResult(failed), cve, { status: 'failed', ran: ['npm ci', 'npm run build'], failedStep: 'npm run build' }).decision).toBe('BLOCKED');
        expect(decideCandidate(toImpactGateResult(applyValidationOutcome(report, 'passed')), cve, { status: 'passed', ran: [] })).toMatchObject({ decision: 'MANUAL_REVIEW', labels: ['needs-review'] });
    });
});
