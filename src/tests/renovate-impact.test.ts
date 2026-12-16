import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnsupportedLockfileError, detectPackageManager, parseNpmLock, parseYarnLock, parseYarnLockText } from '../core/renovate/impact/lockfile';
import { classifyUpdate, compareSemver, diffLockGraphs, isSemverBreaking } from '../core/renovate/impact/lockfile-diff';
import { satisfies } from '../core/renovate/impact/semver-range';
import { exportSubpaths, isSafePackageSpec, manifestSignals, repositoryUrl } from '../core/renovate/impact/manifest-diff';
import { importReferences, packageOfSpecifier, scriptReferences, typedPackage } from '../core/renovate/impact/source-usage';
import { assessDependency, renderImpactMarkdown, toImpactGateResult } from '../core/renovate/impact/impact-report';
import { analyzeImpact } from '../core/renovate/impact/analyze';
import { parseAnalyzeArgs } from '../cli/commands/renovate-analyze';

const npmLock = (packages: Record<string, object>) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...packages } });

describe('lockfile reading', () => {
    it('npm: resolves nested installs before hoisted ones and skips bundled packages', () => {
        const graph = parseNpmLock({ dependencies: { a: '^1.0.0' } }, npmLock({
            'node_modules/a': { version: '1.0.0', dependencies: { b: '^2.0.0', c: '*' } },
            'node_modules/a/node_modules/b': { version: '2.1.0' },
            'node_modules/b': { version: '1.0.0' },
            'node_modules/c': { version: '3.0.0', dependencies: { d: '*' } },
            'node_modules/c/node_modules/d': { version: '1.0.0', inBundle: true }
        }));
        expect(graph.resolve('', 'a')).toBe('node_modules/a');
        expect(graph.resolve('node_modules/a', 'b')).toBe('node_modules/a/node_modules/b');
        expect(graph.resolve('', 'b')).toBe('node_modules/b');
        expect(graph.resolve('node_modules/a', 'c')).toBe('node_modules/c');
        expect(graph.nodes.has('node_modules/c/node_modules/d')).toBe(false);
    });

    it('npm: rejects lockfileVersion 1 with an upgrade hint', () => {
        expect(() => parseNpmLock({}, JSON.stringify({ lockfileVersion: 1, dependencies: {} }))).toThrow(/npm 7 or newer/);
    });

    const YARN = [
        '# yarn lockfile v1',
        '',
        '',
        '"@babel/code-frame@7.10.4", "@babel/code-frame@^7.10.0":',
        '  version "7.10.4"',
        '  resolved "https://registry.yarnpkg.com/@babel/code-frame/-/code-frame-7.10.4.tgz#abc"',
        '  dependencies:',
        '    "@babel/highlight" "^7.10.4"',
        '',
        '"@babel/highlight@^7.10.4":',
        '  version "7.25.9"',
        '',
        'lodash@^4.17.20:',
        '  version "4.17.21"',
        '  optionalDependencies:',
        '    fsevents "~2.3.2"',
        ''
    ].join('\r\n');

    it('Yarn v1: parses quoted, scoped and multi-selector entries (CRLF too)', () => {
        const entries = parseYarnLockText(YARN);
        expect(entries.map(e => [e.selectors, e.version])).toEqual([
            [['@babel/code-frame@7.10.4', '@babel/code-frame@^7.10.0'], '7.10.4'],
            [['@babel/highlight@^7.10.4'], '7.25.9'],
            [['lodash@^4.17.20'], '4.17.21']
        ]);
        expect(entries[2]!.dependencies).toEqual({ fsevents: '~2.3.2' });

        const graph = parseYarnLock({ dependencies: { '@babel/code-frame': '^7.10.0', lodash: '^4.17.20' } }, YARN);
        const frame = graph.resolve('', '@babel/code-frame')!;
        expect(frame).toBe('@babel/code-frame@7.10.4');
        expect(graph.resolve(frame, '@babel/highlight')).toBe('@babel/highlight@7.25.9');
    });

    it('rejects Yarn 2+ lockfiles and ambiguous or missing lockfiles', () => {
        expect(() => parseYarnLockText('__metadata:\n  version: 6\n')).toThrow(UnsupportedLockfileError);
        expect(() => detectPackageManager({ packageJson: {}, hasPackageLock: true, hasYarnLock: true })).toThrow(/Both/);
        expect(detectPackageManager({ packageJson: { packageManager: 'yarn@1.22.22' }, hasPackageLock: true, hasYarnLock: true })).toBe('yarn');
        expect(() => detectPackageManager({ packageJson: { packageManager: 'yarn@4.5.0' }, hasPackageLock: false, hasYarnLock: true })).toThrow(/Yarn 2 and newer are not supported/);
        expect(() => detectPackageManager({ packageJson: {}, hasPackageLock: false, hasYarnLock: false })).toThrow(/No package-lock/);
    });
});

describe('semver', () => {
    it('classifies updates, including breaking changes below 1.0', () => {
        expect(classifyUpdate('1.2.3', '2.0.0')).toBe('major');
        expect(classifyUpdate('1.2.3', '1.3.0')).toBe('minor');
        expect(classifyUpdate('1.2.3', '1.2.3')).toBe('range');
        expect(classifyUpdate(null, '1.0.0')).toBe('added');
        expect(classifyUpdate('1.0.0-beta.1', '1.0.0-beta.2')).toBe('prerelease');
        expect(isSemverBreaking('0.27.2', '0.36.0')).toBe(true);
        expect(isSemverBreaking('0.0.3', '0.0.4')).toBe(true);
        expect(isSemverBreaking('1.10.0', '1.11.0')).toBe(false);
        expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBeGreaterThan(0);
        expect(compareSemver('1.0.0-rc.10', '1.0.0-rc.9')).toBeGreaterThan(0);
    });

    it.each([
        ['18.20.0', '>=18', true], ['16.0.0', '>=18', false],
        ['24.22.3', '^20.19.0 || >=22.12.0', true], ['21.0.0', '^20.19.0 || >=22.12.0', false],
        ['7.18.7', '^7.10.1', true], ['8.0.0', '^7 || ^8', true], ['0.3.1', '^0.2.0', false],
        ['0.2.9', '~0.2.1', true], ['1.5.0', '1.x', true], ['2.0.0', '1.x', false],
        ['5.0.0', '*', true], ['2.3.0', '1.0.0 - 2.3', true], ['2.4.0', '1.0.0 - 2.3', false],
        ['3.0.0-beta.1', '^2.0.0', false], ['3.0.0-beta.2', '>=3.0.0-beta.1', true],
        ['19.0.0', '>= 18', true], ['1.2.3', 'latest', null]
    ])('satisfies(%s, %s) = %s', (version, range, expected) => {
        expect(satisfies(version, range)).toBe(expected);
    });
});

describe('lockfile diff', () => {
    it('reports direct and transitive changes with the path that pulls them in', () => {
        const before = parseNpmLock({ dependencies: { axios: '^0.27.0' } }, npmLock({
            'node_modules/axios': { version: '0.27.2', dependencies: { 'form-data': '^4.0.0' } },
            'node_modules/form-data': { version: '4.0.0' }
        }));
        const after = parseNpmLock({ dependencies: { axios: '^1.7.0' } }, npmLock({
            'node_modules/axios': { version: '1.7.9', dependencies: { 'form-data': '^4.0.0', 'proxy-from-env': '^1.1.0' } },
            'node_modules/form-data': { version: '4.0.1' },
            'node_modules/proxy-from-env': { version: '1.1.0' }
        }));
        const diff = diffLockGraphs(before, after);
        expect(diff.direct).toEqual([expect.objectContaining({ name: 'axios', oldVersion: '0.27.2', newVersion: '1.7.9', updateType: 'major', oldRange: '^0.27.0', newRange: '^1.7.0', dependencyType: 'production' })]);
        expect(diff.transitive.map(t => [t.name, t.updateType, t.path.join('>')])).toEqual([
            ['form-data', 'patch', 'axios>form-data'],
            ['proxy-from-env', 'added', 'axios>proxy-from-env']
        ]);
    });
});

describe('manifest signals', () => {
    const ctx = { installedVersion: (name: string) => ({ react: '18.3.1', vite: '7.3.8' } as Record<string, string>)[name] ?? null, nodeVersion: '24.22.3' };

    it('flags a peer requirement only when the installed version no longer satisfies it', () => {
        const widened = manifestSignals({ peerDependencies: { vite: '^6 || ^7' } }, { peerDependencies: { vite: '^6 || ^7 || ^8' } }, ctx);
        expect(widened[0]).toMatchObject({ field: 'peerDependencies', needsReview: false });
        const unmet = manifestSignals({ peerDependencies: { react: '>=18' } }, { peerDependencies: { react: '>=19' } }, ctx);
        expect(unmet[0]).toMatchObject({ needsReview: true });
        expect(unmet[0]!.label).toContain("'react' 18.3.1 is installed but >=19 is required");
        const missing = manifestSignals({}, { peerDependencies: { 'react-dom': '*', '@types/react': '*' }, peerDependenciesMeta: { '@types/react': { optional: true } } }, ctx);
        expect(missing[0]!.label).toContain("new required peer 'react-dom@*'");
        expect(missing[0]!.label).not.toContain('@types/react');
    });

    it('flags removed export subpaths and newly added exports, not added subpaths', () => {
        expect(exportSubpaths({ import: './a.mjs', require: './a.cjs' })).toEqual(new Set(['.']));
        expect(manifestSignals({ exports: { '.': './a.js', './x': './x.js' } }, { exports: { '.': './a.js' } }, ctx)[0]).toMatchObject({ needsReview: true, label: 'Export subpaths removed: ./x' });
        expect(manifestSignals({ exports: { '.': './a.js' } }, { exports: { '.': './a.js', './y': './y.js' } }, ctx)[0]).toMatchObject({ needsReview: false });
        expect(manifestSignals({ main: 'index.js' }, { main: 'index.js', exports: { '.': './index.js' } }, ctx)[0]).toMatchObject({ field: 'exports', needsReview: true });
    });

    it('flags engines only when the pipeline Node.js version is excluded, and deprecations', () => {
        expect(manifestSignals({ engines: { node: '>=18' } }, { engines: { node: '>=20' } }, ctx)[0]).toMatchObject({ needsReview: false });
        expect(manifestSignals({ engines: { node: '>=18' } }, { engines: { node: '>=26' } }, ctx)[0]).toMatchObject({ needsReview: true });
        expect(manifestSignals({}, { deprecated: 'use b' }, ctx)[0]).toMatchObject({ field: 'deprecated', needsReview: true });
    });

    it('normalizes repository URLs and validates package specs', () => {
        expect(repositoryUrl({ repository: { url: 'git+https://github.com/axios/axios.git' } })).toBe('https://github.com/axios/axios');
        expect(repositoryUrl({ repository: 'github:lodash/lodash' })).toBe('https://github.com/lodash/lodash');
        expect(repositoryUrl({ repository: 'git@github.com:a/b.git' })).toBe('https://github.com/a/b');
        expect(isSafePackageSpec('@scope/pkg', '1.2.3-beta.1')).toBe(true);
        expect(isSafePackageSpec('pkg & calc', '1.0.0')).toBe(false);
        expect(isSafePackageSpec('pkg', '1.0.0|x')).toBe(false);
    });
});

describe('source usage', () => {
    it('finds imports by package (subpaths, scoped, require, dynamic import, @types)', () => {
        expect(packageOfSpecifier('lodash/fp')).toBe('lodash');
        expect(packageOfSpecifier('@scope/pkg/sub')).toBe('@scope/pkg');
        expect(packageOfSpecifier('./local')).toBeNull();
        expect(packageOfSpecifier('node:fs')).toBeNull();
        expect(typedPackage('@types/babel__core')).toBe('@babel/core');

        const refs = importReferences([
            { file: 'src/a.ts', line: 1, text: "import { get } from 'lodash/fp';" },
            { file: 'src/b.ts', line: 7, text: "const x = require('@scope/pkg'); const y = await import(\"react\");" },
            { file: 'src/c.ts', line: 2, text: "import './styles.css';" }
        ], ['lodash', '@scope/pkg', 'react', '@types/react', 'unused']);
        expect(refs.get('lodash')).toEqual([{ file: 'src/a.ts', line: 1, column: 21, kind: 'import', snippet: "import { get } from 'lodash/fp';" }]);
        expect(refs.get('@scope/pkg')![0]!.column).toBe(19);
        expect(refs.get('@types/react')).toHaveLength(1);
        expect(refs.get('unused')).toEqual([]);
    });

    it('finds executables in package.json scripts as whole words', () => {
        const scripts = { build: 'tsc -p . && vite build', lint: 'eslint-plugin-x', start: 'npx serve dist' };
        expect(scriptReferences(scripts, ['vite']).map(r => r.snippet)).toEqual(['"build": "tsc -p . && vite build"']);
        expect(scriptReferences(scripts, ['eslint'])).toEqual([]);
        expect(scriptReferences(scripts, ['serve'])).toHaveLength(1);
    });
});

describe('impact assessment', () => {
    const change = { name: 'x', dependencyType: 'production' as const, oldRange: '^1', newRange: '^2', oldVersion: '1.0.0', newVersion: '2.0.0', updateType: 'major' as const, semverBreaking: true };
    const ref = { file: 'src/a.ts', line: 1, column: 1, kind: 'import' as const, snippet: "import x from 'x'" };
    const assess = (over: Partial<Parameters<typeof assessDependency>[0]>) =>
        assessDependency({ change, signals: [], references: [], registryError: null, repositoryUrl: null, ...over });

    it('POTENTIAL when used and breaking, NOT_OBSERVED otherwise, UNKNOWN without registry data', () => {
        expect(assess({ references: [ref] }).status).toBe('POTENTIAL_IMPACT');
        expect(assess({}).status).toBe('NOT_OBSERVED');
        expect(assess({ change: { ...change, updateType: 'minor', semverBreaking: false }, references: [ref] }).status).toBe('NOT_OBSERVED');
        expect(assess({ change: { ...change, updateType: 'minor', semverBreaking: false }, references: [ref], signals: [{ field: 'exports', label: 'removed', needsReview: true }] }).status).toBe('POTENTIAL_IMPACT');
        expect(assess({ references: [ref], registryError: 'E404' }).status).toBe('UNKNOWN');
    });
});

describe('analyze from git commits', () => {
    let dir: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
    const write = (file: string, content: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), content);
    };

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-impact-'));
        git('init', '-q', '-b', 'dev');
        git('config', 'user.email', 't@example.invalid');
        git('config', 'user.name', 't');
        write('package.json', JSON.stringify({ dependencies: { axios: '^0.27.0' }, scripts: { build: 'tsc' } }));
        write('package-lock.json', npmLock({ 'node_modules/axios': { version: '0.27.2' } }));
        write('src/api file.ts', "import axios from 'axios';\n");
        git('add', '-A');
        git('commit', '-qm', 'base');
        git('checkout', '-qb', 'renovate/axios-1.x');
        write('package.json', JSON.stringify({ dependencies: { axios: '^1.7.0' }, scripts: { build: 'tsc' } }));
        write('package-lock.json', npmLock({ 'node_modules/axios': { version: '1.7.9' } }));
        git('commit', '-qam', 'update');
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('reads both commits from git, finds usage, and maps to the gate result', async () => {
        const baseline = git('merge-base', 'dev', 'HEAD');
        const fetched: string[] = [];
        const report = await analyzeImpact({
            cwd: dir,
            baseline: { ref: 'dev', sha: baseline },
            candidate: { ref: 'HEAD', sha: git('rev-parse', 'HEAD') },
            fetchManifest: async (name, version) => { fetched.push(`${name}@${version}`); return { name, version, repository: 'github:axios/axios' }; }
        });
        expect(fetched.sort()).toEqual(['axios@0.27.2', 'axios@1.7.9']);
        expect(report.overall).toBe('POTENTIAL_IMPACT');
        expect(report.dependencies[0]!.references[0]).toMatchObject({ file: 'src/api file.ts', line: 1 });
        expect(toImpactGateResult(report)).toEqual({ statuses: ['POTENTIAL_IMPACT'], majorUpdate: true });
        expect(renderImpactMarkdown(report)).toContain('`src/api file.ts:1:');
    });

    it('marks registry failures as UNKNOWN instead of failing the run', async () => {
        const report = await analyzeImpact({
            cwd: dir,
            baseline: { ref: 'dev', sha: git('rev-parse', 'dev') },
            candidate: { ref: 'HEAD', sha: git('rev-parse', 'HEAD') },
            fetchManifest: async () => { throw new Error('E404 not found'); }
        });
        expect(report.dependencies[0]).toMatchObject({ status: 'UNKNOWN', registryError: 'E404 not found' });
    });
});

describe('analyze arguments', () => {
    it('parses options and rejects unknown ones', () => {
        expect(parseAnalyzeArgs(['--base', 'develop', '--no-registry', '--output', 'out'])).toEqual({ candidate: 'HEAD', base: 'develop', registry: false, releaseNotes: true, json: false, output: 'out' });
        expect(() => parseAnalyzeArgs(['--nope'])).toThrow(/Unknown option/);
        expect(() => parseAnalyzeArgs(['--base'])).toThrow(/needs a value/);
    });
});
