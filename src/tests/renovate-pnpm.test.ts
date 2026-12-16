import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { firstCommittedLockfile } from '../core/renovate/impact/git-source';
import { UnsupportedLockfileError, bothLockfilesNote, detectPackageManager, lockTextForScan, parseLockGraph, parsePnpmLock, pnpmLockfileVersion, selectLockfile } from '../core/renovate/impact/lockfile';
import { dependencyPaths, diffLockGraphs } from '../core/renovate/impact/lockfile-diff';
import { analyzeImpact } from '../core/renovate/impact/analyze';
import { inspectProjectAt, sshDependencies } from '../core/renovate/pipeline/project-checks';
import { PNPM_FOR_LOCKFILE, ToolName, YARN1_VERSION, describeTool, ensurePnpm, ensureYarn1, pnpmRequirement, withToolsPath, writeToolLaunchers } from '../core/renovate/validation/package-manager-tools';
import { stepLabel, validateApplication, validationSteps } from '../core/renovate/validation/run-validation';
import { pathTo, reproduceCommands, sshFailureHint, vulnerabilityFix } from '../core/renovate/remediation/evidence-pack';
import { generateJenkinsfile } from '../core/automate';

/** Written by pnpm 10.34.10 (lockfile 9.0; pnpm 9, 11 and 12 write the same) */
const LOCK_V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      lodash:
        specifier: 4.17.20
        version: 4.17.20
      react:
        specifier: 18.3.1
        version: 18.3.1
      react-dom:
        specifier: 18.3.1
        version: 18.3.1(react@18.3.1)
    devDependencies:
      minimist:
        specifier: 1.2.5
        version: 1.2.5

packages:

  js-tokens@4.0.0:
    resolution: {integrity: sha512-a==}

  lodash@4.17.20:
    resolution: {integrity: sha512-b==}

  loose-envify@1.4.0:
    resolution: {integrity: sha512-c==}
    hasBin: true

  minimist@1.2.5:
    resolution: {integrity: sha512-d==}

  react-dom@18.3.1:
    resolution: {integrity: sha512-e==}
    peerDependencies:
      react: ^18.3.1

  react@18.3.1:
    resolution: {integrity: sha512-f==}
    engines: {node: '>=0.10.0'}

  scheduler@0.23.2:
    resolution: {integrity: sha512-g==}

snapshots:

  js-tokens@4.0.0: {}

  lodash@4.17.20: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  minimist@1.2.5: {}

  react-dom@18.3.1(react@18.3.1):
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0

  scheduler@0.23.2:
    dependencies:
      loose-envify: 1.4.0
`;

/** Written by pnpm 8.15.9 (lockfile 6.0) for the same package.json */
const LOCK_V6 = `lockfileVersion: '6.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

dependencies:
  lodash:
    specifier: 4.17.20
    version: 4.17.20
  react:
    specifier: 18.3.1
    version: 18.3.1
  react-dom:
    specifier: 18.3.1
    version: 18.3.1(react@18.3.1)

devDependencies:
  minimist:
    specifier: 1.2.5
    version: 1.2.5

packages:

  /js-tokens@4.0.0:
    resolution: {integrity: sha512-a==}
    dev: false

  /lodash@4.17.20:
    resolution: {integrity: sha512-b==}
    dev: false

  /loose-envify@1.4.0:
    resolution: {integrity: sha512-c==}
    hasBin: true
    dependencies:
      js-tokens: 4.0.0
    dev: false

  /minimist@1.2.5:
    resolution: {integrity: sha512-d==}
    dev: true

  /react-dom@18.3.1(react@18.3.1):
    resolution: {integrity: sha512-e==}
    peerDependencies:
      react: ^18.3.1
    dependencies:
      loose-envify: 1.4.0
      react: 18.3.1
      scheduler: 0.23.2
    dev: false

  /react@18.3.1:
    resolution: {integrity: sha512-f==}
    dependencies:
      loose-envify: 1.4.0
    dev: false

  /scheduler@0.23.2:
    resolution: {integrity: sha512-g==}
    dependencies:
      loose-envify: 1.4.0
    dev: false
`;

const MANIFEST = { dependencies: { lodash: '4.17.20', react: '18.3.1', 'react-dom': '18.3.1' }, devDependencies: { minimist: '1.2.5' }, scripts: { test: 'vitest run', build: 'vite build' } };

/** A workspace with a catalog, an alias, a workspace link and a GitHub tarball */
const LOCK_WORKSPACE = `lockfileVersion: '9.0'

catalogs:
  default:
    react:
      specifier: ^18.3.0
      version: 18.3.1

importers:

  .:
    dependencies:
      react:
        specifier: 'catalog:'
        version: 18.3.1
      my-lodash:
        specifier: npm:lodash@4.17.21
        version: lodash@4.17.21
      shared:
        specifier: workspace:*
        version: link:packages/shared
      is-number:
        specifier: github:jonschlinkert/is-number#7.0.0
        version: https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1

  packages/shared:
    dependencies:
      axios:
        specifier: ^1.7.0
        version: 1.7.9

packages:

  axios@1.7.9:
    resolution: {integrity: sha512-x==}

  is-number@https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1:
    resolution: {gitHosted: true, tarball: https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1}
    version: 7.0.0

  lodash@4.17.21:
    resolution: {integrity: sha512-y==}

  react@18.3.1:
    resolution: {integrity: sha512-f==}

  internal-tool@git+ssh://git@gitea.company.example/team/tool.git#abc:
    resolution: {commit: abc, repo: git+ssh://git@gitea.company.example/team/tool.git, type: git}
    version: 1.0.0

snapshots:

  axios@1.7.9: {}

  is-number@https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1: {}

  lodash@4.17.21: {}

  react@18.3.1: {}

  internal-tool@git+ssh://git@gitea.company.example/team/tool.git#abc: {}
`;

describe('pnpm lockfiles', () => {
    it('reads lockfile 9.0: importers, snapshots, peer suffixes', () => {
        const graph = parsePnpmLock(MANIFEST, LOCK_V9);
        expect(graph.manager).toBe('pnpm');
        const reactDom = graph.resolve('', 'react-dom')!;
        expect(reactDom).toBe('react-dom@18.3.1(react@18.3.1)');
        expect(graph.nodes.get(reactDom)).toMatchObject({ name: 'react-dom', version: '18.3.1' });
        expect(graph.resolve(reactDom, 'scheduler')).toBe('scheduler@0.23.2');
        expect(graph.resolve('scheduler@0.23.2', 'loose-envify')).toBe('loose-envify@1.4.0');
        expect(graph.root.devDependencies).toEqual({ minimist: '1.2.5' });
        expect(graph.root.scripts).toEqual(MANIFEST.scripts);
        expect(dependencyPaths(graph).get('js-tokens@4.0.0')).toEqual(['react', 'loose-envify', 'js-tokens']);
    });

    it('reads lockfile 6.0 into the same graph', () => {
        const v6 = parsePnpmLock(MANIFEST, LOCK_V6);
        const v9 = parsePnpmLock(MANIFEST, LOCK_V9);
        const summary = (g: typeof v6) => [...g.nodes.values()].map(n => `${n.name}@${n.version}`).sort();
        expect(summary(v6)).toEqual(summary(v9));
        expect(v6.resolve('', 'react-dom')).toBe('/react-dom@18.3.1(react@18.3.1)');
        expect(v6.resolve('/react-dom@18.3.1(react@18.3.1)', 'react')).toBe('/react@18.3.1');
        expect(diffLockGraphs(v6, v9)).toEqual({ direct: [], transitive: [] });
    });

    it('reads catalogs, aliases, workspace links and tarball dependencies', () => {
        const graph = parsePnpmLock({}, LOCK_WORKSPACE);
        // 'catalog:' -> the range from the catalog; the root importer is the project
        expect(graph.root.dependencies).toMatchObject({ react: '^18.3.0', 'my-lodash': 'npm:lodash@4.17.21' });
        expect(graph.resolve('', 'react')).toBe('react@18.3.1');
        expect(graph.resolve('', 'my-lodash')).toBe('lodash@4.17.21');
        expect(graph.resolve('', 'shared')).toBeUndefined();
        expect(graph.nodes.get(graph.resolve('', 'is-number')!)).toMatchObject({ name: 'is-number', version: '7.0.0' });
        // Packages of other workspace members are in the graph (compared, scanned), not direct dependencies
        expect(graph.nodes.has('axios@1.7.9')).toBe(true);
        expect(Object.keys(graph.root.dependencies!)).not.toContain('axios');
    });

    it('sees an update made in the catalog as a direct change', () => {
        const before = parsePnpmLock({}, LOCK_WORKSPACE);
        const after = parsePnpmLock({}, LOCK_WORKSPACE
            .replace('specifier: ^18.3.0\n      version: 18.3.1', 'specifier: ^19.0.0\n      version: 19.0.0')
            .replace("specifier: 'catalog:'\n        version: 18.3.1", "specifier: 'catalog:'\n        version: 19.0.0")
            .replace(/react@18\.3\.1/g, 'react@19.0.0'));
        expect(diffLockGraphs(before, after).direct).toEqual([expect.objectContaining({ name: 'react', oldRange: '^18.3.0', newRange: '^19.0.0', oldVersion: '18.3.1', newVersion: '19.0.0', updateType: 'major' })]);
    });

    it('rejects pnpm 7 and unknown lockfiles with a clear message', () => {
        expect(() => parsePnpmLock({}, "lockfileVersion: '5.4'\n")).toThrow(/pnpm 7 or older.*pnpm 8 or newer/);
        expect(() => parsePnpmLock({}, "lockfileVersion: '10.0'\n")).toThrow(/does not read yet/);
        expect(() => parsePnpmLock({}, "lockfileVersion: '5.4'\n")).toThrow(UnsupportedLockfileError);
        expect(pnpmLockfileVersion(LOCK_V9)).toBe('9.0');
        expect(pnpmLockfileVersion(LOCK_V6)).toBe('6.0');
    });

    it('clears dev flags for Trivy in lockfile 6.0 only (Trivy skips them there)', () => {
        const scanned = lockTextForScan('pnpm', LOCK_V6);
        expect(scanned).not.toMatch(/dev: true/);
        expect(scanned.match(/dev: false/g)).toHaveLength(7);
        expect(lockTextForScan('pnpm', LOCK_V6.replace(/\n/g, '\r\n'))).not.toMatch(/dev: true/);
        expect(lockTextForScan('pnpm', LOCK_V9)).toBe(LOCK_V9);
        expect(lockTextForScan('npm', '{"dev": true}')).toBe('{"dev": true}');
    });
});

describe('choosing the lockfile with pnpm', () => {
    const read = (files: Record<string, string>) => (file: string) => files[file] ?? null;

    it('uses pnpm-lock.yaml alone, or the one package.json names', () => {
        expect(detectPackageManager({ packageJson: {}, hasPackageLock: false, hasYarnLock: false, hasPnpmLock: true })).toBe('pnpm');
        expect(detectPackageManager({ packageJson: { packageManager: 'pnpm@10.34.10' }, hasPackageLock: true, hasYarnLock: false, hasPnpmLock: true })).toBe('pnpm');
        expect(detectPackageManager({ packageJson: { packageManager: 'npm@11.0.0' }, hasPackageLock: true, hasYarnLock: true, hasPnpmLock: true })).toBe('npm');
        expect(() => detectPackageManager({ packageJson: {}, hasPackageLock: true, hasYarnLock: true, hasPnpmLock: true })).toThrow(/package-lock\.json, yarn\.lock and pnpm-lock\.yaml all exist/);
        expect(() => detectPackageManager({ packageJson: {}, hasPackageLock: false, hasYarnLock: false })).toThrow(/No package-lock\.json, yarn\.lock or pnpm-lock\.yaml/);
    });

    it('picks the lockfile committed first among the ones present', () => {
        const asked: string[][] = [];
        const lockfile = selectLockfile({}, read({ 'package-lock.json': '{}', 'pnpm-lock.yaml': LOCK_V9 }), present => { asked.push(present); return 'pnpm'; });
        expect(asked).toEqual([['npm', 'pnpm']]);
        expect(lockfile).toEqual({ manager: 'pnpm', lockText: LOCK_V9, note: 'Both package-lock.json and pnpm-lock.yaml exist; using pnpm because pnpm-lock.yaml was committed first. Delete package-lock.json, or set "packageManager" in package.json.' });
        expect(bothLockfilesNote('yarn')).toBe('Both package-lock.json and yarn.lock exist; using Yarn because yarn.lock was committed first. Delete package-lock.json, or set "packageManager" in package.json.');
        // No question when package.json decides
        expect(selectLockfile({ packageManager: 'pnpm@9.15.9' }, read({ 'package-lock.json': '{}', 'pnpm-lock.yaml': LOCK_V9 }), () => { throw new Error('not asked'); }).manager).toBe('pnpm');
    });

    describe('from git history', () => {
        let dir: string;
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
        beforeAll(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-pnpm-history-'));
            git('init', '-q', '-b', 'dev');
            git('config', 'user.email', 't@example.invalid');
            git('config', 'user.name', 't');
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(MANIFEST));
            fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), LOCK_V9);
            git('add', '-A');
            execFileSync('git', ['commit', '-qm', 'pnpm'], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
            fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
            git('add', '-A');
            execFileSync('git', ['commit', '-qm', 'accident'], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: '2026-02-01T00:00:00Z' } });
        });
        afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

        it('finds pnpm-lock.yaml first, and Prepare says so', () => {
            expect(firstCommittedLockfile(dir, 'HEAD', ['npm', 'pnpm'])).toBe('pnpm');
            // The default (npm and Yarn) still needs both of them in the history
            expect(firstCommittedLockfile(dir, 'HEAD')).toBeNull();
            const { rows, project } = inspectProjectAt(dir, 'HEAD');
            expect(project?.lockfile.manager).toBe('pnpm');
            expect(rows[0]).toMatchObject({ level: 'warning', name: 'Project' });
            expect(rows[0]!.detail).toMatch(/^pnpm \(pnpm-lock\.yaml, lockfile 9\.0\)\. Both package-lock\.json and pnpm-lock\.yaml exist; using pnpm/);
        });
    });
});

describe('Prepare checks for pnpm projects', () => {
    it('finds SSH-only dependencies in pnpm-lock.yaml; GitHub ones are fetched over HTTPS', () => {
        expect(sshDependencies('pnpm', {}, LOCK_WORKSPACE)).toEqual([
            { name: 'internal-tool', url: 'git+ssh://git@gitea.company.example/team/tool.git', file: 'pnpm-lock.yaml' }
        ]);
        expect(sshDependencies('pnpm', { dependencies: { ruckus: 'git+ssh://git@github.com/frontendtritronik/ruckus.git' } }, LOCK_V9)).toEqual([]);
        expect(sshDependencies('pnpm', { devDependencies: { tool: 'git@gitea.company.example:team/tool.git' } }, LOCK_V9)).toEqual([
            { name: 'tool', url: 'git@gitea.company.example:team/tool.git', file: 'package.json' }
        ]);
        const quoted = "  /tool@1.0.0:\n    resolution: {commit: abc, repo: 'git@gitea.company.example:team/tool.git', type: git}\n";
        expect(sshDependencies('pnpm', {}, quoted).map(d => d.name)).toEqual(['tool']);
    });

    describe('rows', () => {
        let dir: string;
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
        beforeAll(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-pnpm-rows-'));
            git('init', '-q', '-b', 'dev');
            git('config', 'user.email', 't@example.invalid');
            git('config', 'user.name', 't');
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'mono' }));
            fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), LOCK_WORKSPACE);
            fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
            git('add', '-A');
            git('commit', '-qm', 'mono');
            git('checkout', '-qb', 'old');
            fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '5.4'\n\nspecifiers: {}\n");
            git('commit', '-qam', 'pnpm 7');
        });
        afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

        it('names pnpm and the workspace, and warns about SSH dependencies', () => {
            const { rows } = inspectProjectAt(dir, 'dev');
            expect(rows.map(r => [r.level, r.name])).toEqual([['info', 'Project'], ['info', 'Workspace'], ['warning', 'SSH deps']]);
            expect(rows[0]!.detail).toBe('pnpm (pnpm-lock.yaml, lockfile 9.0)');
            expect(rows[2]!.detail).toMatch(/so 'pnpm install' fails on every branch and Renovate cannot update pnpm-lock\.yaml\..*pnpm add -D "git\+https/);
        });

        it('warns in Prepare when the lockfile is from pnpm 7', () => {
            const { rows, project } = inspectProjectAt(dir, 'old');
            expect(project).toBeNull();
            expect(rows).toEqual([{ level: 'warning', name: 'Project', detail: expect.stringMatching(/lockfileVersion 5\.4 \(pnpm 7 or older\).*every branch reports "check could not run"/) }]);
        });
    });
});

describe('pnpm and Yarn provided by Ruckus', () => {
    let root: string;
    beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-tools-')); });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    /** A fake machine: what is on PATH, and which installs work */
    function machine(onPath: Partial<Record<ToolName, string>>, installWorks = true) {
        const installs: string[] = [];
        const installed = new Map<string, string>();
        return {
            installs,
            probe: (name: ToolName, binDir: string | null) => binDir === null ? onPath[name] ?? null : installed.get(binDir) ?? null,
            install: (name: ToolName, version: string, dir: string) => {
                installs.push(`${name}@${version}`);
                if (!installWorks) return 'npm ERR! network';
                installed.set(path.join(dir, 'node_modules', '.bin'), version);
                return null;
            }
        };
    }

    it('takes the version from "packageManager", else any pnpm that writes the lockfile format', () => {
        expect(pnpmRequirement({ packageManager: 'pnpm@9.15.9+sha512.abcdef' }, LOCK_V9)).toMatchObject({ exact: '9.15.9', fallback: PNPM_FOR_LOCKFILE[9], reason: 'package.json' });
        const v9 = pnpmRequirement({}, LOCK_V9);
        expect([v9.majors(9), v9.majors(10), v9.majors(12), v9.majors(8)]).toEqual([true, true, true, false]);
        expect(v9).toMatchObject({ fallback: '10.34.10', reason: 'lockfile 9.0' });
        const v6 = pnpmRequirement({}, LOCK_V6);
        expect([v6.majors(8), v6.majors(9)]).toEqual([true, false]);
        expect(v6.fallback).toBe('8.15.9');
        // Anything that is not a plain version never reaches the shell
        expect(pnpmRequirement({ packageManager: 'pnpm@latest; rm -rf /' }, LOCK_V9).exact).toBeUndefined();
    });

    it('uses a suitable pnpm on PATH, otherwise installs the right one once', () => {
        const onPath = machine({ pnpm: '10.2.0' });
        expect(ensurePnpm(pnpmRequirement({}, LOCK_V9), { toolsRoot: root, ...onPath })).toMatchObject({ ok: true, version: '10.2.0', binDir: null, source: 'path' });
        expect(onPath.installs).toEqual([]);

        // pnpm 10 cannot write lockfile 6.0: pnpm 8 is installed, and reused on the next run
        const tools = machine({ pnpm: '10.2.0' });
        const first = ensurePnpm(pnpmRequirement({}, LOCK_V6), { toolsRoot: root, ...tools });
        expect(first).toMatchObject({ ok: true, version: '8.15.9', source: 'installed', binDir: path.join(root, 'pnpm', '8.15.9', 'node_modules', '.bin') });
        expect(first.ok && first.reason).toBe('lockfile 6.0; pnpm 10.2.0 on PATH writes another format');
        expect(ensurePnpm(pnpmRequirement({}, LOCK_V6), { toolsRoot: root, ...tools })).toMatchObject({ ok: true, source: 'cached' });
        expect(tools.installs).toEqual(['pnpm@8.15.9']);

        // "packageManager" is exact
        const exact = machine({ pnpm: '10.2.0' });
        expect(ensurePnpm(pnpmRequirement({ packageManager: 'pnpm@10.34.10' }, LOCK_V9), { toolsRoot: root, ...exact })).toMatchObject({ ok: true, version: '10.34.10', source: 'installed' });
    });

    it('reports a failed install, and without a tools folder only PATH counts', () => {
        const offline = machine({}, false);
        const result = ensurePnpm(pnpmRequirement({}, LOCK_V9), { toolsRoot: root, ...offline });
        expect(result).toMatchObject({ ok: false, name: 'pnpm' });
        expect(!result.ok && result.error).toMatch(/pnpm 10\.34\.10 is not on PATH, and installing it failed \(npm ERR! network\)/);
        expect(fs.existsSync(path.join(root, 'pnpm', '10.34.10'))).toBe(false);
        expect(ensurePnpm(pnpmRequirement({}, LOCK_V9), { ...machine({}) })).toMatchObject({ ok: false, error: 'pnpm 10.34.10 is not on PATH.' });
    });

    it('provides Yarn 1 when PATH has none (or only Yarn 2+)', () => {
        expect(ensureYarn1({ toolsRoot: root, ...machine({ yarn: '1.22.21' }) })).toMatchObject({ ok: true, source: 'path', version: '1.22.21' });
        const berry = machine({ yarn: '4.5.0' });
        expect(ensureYarn1({ toolsRoot: root, ...berry })).toMatchObject({ ok: true, version: YARN1_VERSION, source: 'installed', reason: 'Yarn 4.5.0 on PATH is not Yarn 1' });
    });

    it('writes launchers for Renovate and removes stale ones', () => {
        const bin = path.join(root, 'work', 'bin');
        const target = path.join(root, 'pnpm', '8.15.9', 'node_modules', '.bin');
        writeToolLaunchers(bin, [{ ok: true, name: 'pnpm', version: '8.15.9', binDir: target, source: 'installed' }]);
        expect(fs.readFileSync(path.join(bin, 'pnpm'), 'utf-8')).toBe(`#!/bin/sh\nexec "${path.join(target, 'pnpm').replace(/\\/g, '/')}" "$@"\n`);
        expect(fs.readFileSync(path.join(bin, 'pnpm.cmd'), 'utf-8')).toBe(`@"${path.join(target, 'pnpm.cmd')}" %*\r\n`);
        // The next project uses the pnpm on PATH: the launcher must not shadow it
        writeToolLaunchers(bin, [{ ok: true, name: 'pnpm', version: '10.2.0', binDir: null, source: 'path' }]);
        expect(fs.readdirSync(bin)).toEqual([]);
    });

    it('puts tool folders in front of PATH, keeping the variable name', () => {
        expect(withToolsPath({ Path: 'C:\\Windows' }, ['C:\\tools'])).toEqual({ Path: ['C:\\tools', 'C:\\Windows'].join(path.delimiter) });
        expect(withToolsPath({ PATH: '/usr/bin' }, [null, '/t'])).toEqual({ PATH: ['/t', '/usr/bin'].join(path.delimiter) });
        expect(withToolsPath({ PATH: '/usr/bin' }, [])).toEqual({ PATH: '/usr/bin' });
    });

    it('describes where the tool comes from', () => {
        expect(describeTool({ ok: true, name: 'pnpm', version: '10.2.0', binDir: null, source: 'path', reason: 'lockfile 9.0' })).toBe('10.2.0 (on PATH; lockfile 9.0)');
        const binDir = path.join(process.cwd(), '.ruckus', 'pnpm', '8.15.9', 'node_modules', '.bin');
        expect(describeTool({ ok: true, name: 'pnpm', version: '8.15.9', binDir, source: 'installed', reason: 'lockfile 6.0' })).toBe(`8.15.9 (installed by Ruckus to ${path.join('.ruckus', 'pnpm', '8.15.9')}; lockfile 6.0)`);
    });
});

describe('install, test and build with pnpm', () => {
    it('runs pnpm install --frozen-lockfile and the scripts', () => {
        expect(validationSteps('pnpm', MANIFEST).map(s => s.command)).toEqual(['pnpm install --frozen-lockfile', 'pnpm run test', 'pnpm run build']);
        expect(stepLabel('pnpm install --frozen-lockfile')).toBe('pnpm install');
        // npm and Yarn are unchanged
        expect(validationSteps('npm', MANIFEST).map(s => s.command)).toEqual(['npm ci --no-audit --no-fund', 'npm run test', 'npm run build']);
        expect(validationSteps('yarn', MANIFEST).map(s => s.command)).toEqual(['yarn install --frozen-lockfile --non-interactive', 'yarn run test', 'yarn run build']);
    });

    it('reports "could not run" when pnpm cannot be provided', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-pnpm-validate-'));
        try {
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(MANIFEST));
            fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), LOCK_V9);
            const result = await validateApplication({
                dir, logFile: path.join(dir, 'log', 'validation.log'), toolsRoot: path.join(dir, 'tools'),
                tools: { probe: () => null, install: () => 'npm ERR! 403' }
            });
            expect(result).toEqual({ status: 'error', error: expect.stringMatching(/^pnpm 10\.34\.10 is not on PATH, and installing it failed \(npm ERR! 403\)/) });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('fix guides for pnpm', () => {
    const finding = { id: 'CVE-1', severity: 'HIGH', package: 'esbuild', installedVersion: '0.18.0', fixedVersion: '0.25.0', title: 't' } as Parameters<typeof vulnerabilityFix>[0];

    it('uses pnpm commands and the pnpm overrides', () => {
        expect(vulnerabilityFix(finding, ['esbuild'], 'pnpm').suggestion).toBe('Update esbuild to 0.25.0 or newer: `pnpm add esbuild@0.25.0`.');
        expect(vulnerabilityFix(finding, ['vite', 'esbuild'], 'pnpm').suggestion).toMatch(/"overrides" in pnpm-workspace\.yaml \(pnpm 10 and newer\) or "pnpm": \{ "overrides" \} in package\.json and run `pnpm install`/);
        expect(reproduceCommands('renovate/x', 'pnpm', { status: 'failed', ran: ['pnpm install', 'pnpm run test'], failedStep: 'pnpm run test', failedStepName: 'test' }))
            .toEqual(['git fetch origin', 'git checkout renovate/x', 'git pull', 'pnpm install --frozen-lockfile', 'pnpm run test']);
        expect(sshFailureHint(['Permission denied (publickey).'], 'pnpm')[0]).toMatch(/`pnpm add -D "git\+https/);
        // npm and Yarn wording is unchanged
        expect(vulnerabilityFix(finding, ['vite', 'esbuild'], 'npm').suggestion).toMatch(/"overrides" in package\.json and run `npm install`/);
        expect(vulnerabilityFix(finding, ['vite', 'esbuild'], 'yarn').suggestion).toMatch(/"resolutions" in package\.json and run `yarn install`/);
        expect(sshFailureHint(['Permission denied (publickey).'])[0]).toMatch(/yarn add -D.*Yarn v1 can resolve/);
    });

    it('finds the chain to a vulnerable package in a pnpm graph', () => {
        expect(pathTo(parseLockGraph('pnpm', MANIFEST, LOCK_V9), 'js-tokens')).toEqual(['react', 'loose-envify', 'js-tokens']);
    });
});

describe('impact analysis on a pnpm project', () => {
    let dir: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-pnpm-impact-'));
        git('init', '-q', '-b', 'dev');
        git('config', 'user.email', 't@example.invalid');
        git('config', 'user.name', 't');
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(MANIFEST));
        fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), LOCK_V9);
        fs.mkdirSync(path.join(dir, 'src'));
        fs.writeFileSync(path.join(dir, 'src', 'util.ts'), "import { merge } from 'lodash';\n");
        git('add', '-A');
        git('commit', '-qm', 'base');
        git('checkout', '-qb', 'renovate/lodash-4.x');
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...MANIFEST, dependencies: { ...MANIFEST.dependencies, lodash: '4.17.21' } }));
        fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), LOCK_V9.replace(/4\.17\.20/g, '4.17.21'));
        git('commit', '-qam', 'update lodash');
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('compares the two commits like npm and Yarn', async () => {
        const report = await analyzeImpact({
            cwd: dir,
            baseline: { ref: 'dev', sha: git('rev-parse', 'dev') },
            candidate: { ref: 'renovate/lodash-4.x', sha: git('rev-parse', 'HEAD') },
            fetchManifest: null
        });
        expect(report.packageManager).toBe('pnpm');
        expect(report.dependencies).toHaveLength(1);
        expect(report.dependencies[0]).toMatchObject({ name: 'lodash', oldVersion: '4.17.20', newVersion: '4.17.21' });
        expect(report.dependencies[0]!.references[0]).toMatchObject({ file: 'src/util.ts', line: 1 });
    });
});

describe('Jenkinsfile', () => {
    it('lets Renovate find the pnpm or Yarn that Prepare installed', () => {
        const file = generateJenkinsfile('gitea', 'team/web', 'git.example.com', 'dev', { cron: 'H 2 * * *', branchLimit: 10, prHourlyLimit: 2 });
        const renovateSteps = file.split('npx --yes renovate@').length - 1;
        expect(file.match(/export PATH="\$PWD\/\.ruckus\/bin:\$PATH"\n\s+npx --yes renovate@/g)).toHaveLength(renovateSteps - 1);
    });
});
