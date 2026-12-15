import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { TRIVY_ASSETS, TRIVY_VERSION, ensureTrivy, extractFromTarGz, extractFromZip, trivyDownloadUrl } from '../core/renovate/security/trivy-install';

/** A zip with deflated entries, written the way release tools do (local headers, central directory, end record) */
function makeZip(entries: Record<string, Buffer>): Buffer {
    const locals: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const [name, data] of Object.entries(entries)) {
        const packed = zlib.deflateRawSync(data);
        const nameBytes = Buffer.from(name);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
        local.writeUInt32LE(zlib.crc32(data), 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        const header = Buffer.alloc(46);
        header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(8, 10);
        header.writeUInt32LE(zlib.crc32(data), 16); header.writeUInt32LE(packed.length, 20); header.writeUInt32LE(data.length, 24);
        header.writeUInt16LE(nameBytes.length, 28); header.writeUInt32LE(offset, 42);
        locals.push(local, nameBytes, packed);
        central.push(header, nameBytes);
        offset += local.length + nameBytes.length + packed.length;
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
}

function tarHeader(name: string, size: number, type: string): Buffer {
    const header = Buffer.alloc(512);
    header.write(name, 0); header.write('0000755\0', 100); header.write(size.toString(8).padStart(11, '0') + '\0', 124);
    header.write(type, 156); header.write('ustar\0', 257); header.write('00', 263);
    header.fill(' ', 148, 156);
    let sum = 0; for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return header;
}

function makeTarGz(entries: Array<{ name: string; data: Buffer; type?: string }>): Buffer {
    const parts: Buffer[] = [];
    for (const entry of entries) {
        parts.push(tarHeader(entry.name, entry.data.length, entry.type ?? '0'), entry.data, Buffer.alloc((512 - entry.data.length % 512) % 512));
    }
    parts.push(Buffer.alloc(1024));
    return zlib.gzipSync(Buffer.concat(parts));
}

const sha = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const dirs: string[] = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-trivy-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** Only files that start with FAKE-TRIVY 'run'; 'trivy' on PATH is missing unless told otherwise */
const probe = (onPath = false) => (executable: string) =>
    executable === 'trivy' ? (onPath ? '0.70.0' : null)
        : fs.existsSync(executable) && fs.readFileSync(executable, 'utf-8').startsWith('FAKE-TRIVY') ? TRIVY_VERSION : null;

describe('Trivy archives', () => {
    it('unpacks trivy.exe from a zip and trivy from a tar.gz', () => {
        const binary = Buffer.from('FAKE-TRIVY windows '.repeat(500));
        const zip = makeZip({ 'LICENSE': Buffer.from('license'), 'README.md': Buffer.from('readme'), 'trivy.exe': binary });
        expect(extractFromZip(zip, 'trivy.exe').equals(binary)).toBe(true);
        expect(() => extractFromZip(zip, 'other.exe')).toThrow(/not found/);

        const damaged = Buffer.from(zip);
        const at = damaged.indexOf(Buffer.from('trivy.exe')) + 'trivy.exe'.length + 5; // inside the deflated data
        damaged[at] = damaged[at]! ^ 0xff;
        expect(() => extractFromZip(damaged, 'trivy.exe')).toThrow();

        const linux = Buffer.from('FAKE-TRIVY linux '.repeat(700));
        const tgz = makeTarGz([
            { name: 'PaxHeaders/trivy', data: Buffer.from('30 mtime=1700000000.000000000\n'), type: 'x' },
            { name: 'contrib/', data: Buffer.alloc(0), type: '5' },
            { name: 'LICENSE', data: Buffer.from('license') },
            { name: './trivy', data: linux }
        ]);
        expect(extractFromTarGz(tgz, 'trivy').equals(linux)).toBe(true);
        expect(() => extractFromTarGz(tgz, 'nope')).toThrow(/not found/);
    });

    it('pins a checksum for every download and points at the GitHub release', () => {
        for (const asset of Object.values(TRIVY_ASSETS)) {
            expect(asset.file).toContain(`trivy_${TRIVY_VERSION}_`);
            expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
        }
        expect(trivyDownloadUrl('trivy_0.77.0_windows-64bit.zip')).toBe('https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_windows-64bit.zip');
    });
});

describe('ensureTrivy', () => {
    const binary = Buffer.from('FAKE-TRIVY linux build');
    const archive = makeTarGz([{ name: 'trivy', data: binary }]);
    const assets = { 'linux-x64': { file: 'trivy_test_Linux-64bit.tar.gz', sha256: sha(archive) } };

    it('uses Trivy on PATH or the --trivy path, without downloading', async () => {
        const download = async () => { throw new Error('must not download'); };
        expect(await ensureTrivy({ workRoot: tempDir(), probe: probe(true), download, platform: 'linux', arch: 'x64', assets }))
            .toMatchObject({ ok: true, executable: 'trivy', source: 'path' });
        const missing = await ensureTrivy({ workRoot: tempDir(), explicit: 'C:/nowhere/trivy.exe', probe: probe(true), download });
        expect(missing).toEqual({ ok: false, error: "Trivy not found at 'C:/nowhere/trivy.exe'." });
    });

    it('downloads, verifies and reuses the pinned release', async () => {
        const workRoot = tempDir();
        const urls: string[] = [];
        const download = async (url: string) => { urls.push(url); return archive; };
        const first = await ensureTrivy({ workRoot, probe: probe(), download, platform: 'linux', arch: 'x64', assets });
        expect(first).toMatchObject({ ok: true, source: 'downloaded', version: TRIVY_VERSION });
        const executable = path.join(workRoot, 'trivy', TRIVY_VERSION, 'trivy');
        expect(first.ok && first.executable).toBe(executable);
        expect(fs.readFileSync(executable).equals(binary)).toBe(true);
        expect(urls).toEqual([`https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_test_Linux-64bit.tar.gz`]);

        // The next run reuses it
        expect(await ensureTrivy({ workRoot, probe: probe(), download, platform: 'linux', arch: 'x64', assets })).toMatchObject({ ok: true, source: 'cached' });
        expect(urls).toHaveLength(1);

        // A changed binary is not trusted: downloaded and verified again
        fs.writeFileSync(executable, 'FAKE-TRIVY but modified');
        expect(await ensureTrivy({ workRoot, probe: probe(), download, platform: 'linux', arch: 'x64', assets })).toMatchObject({ ok: true, source: 'downloaded' });
        expect(urls).toHaveLength(2);
        expect(fs.readFileSync(executable).equals(binary)).toBe(true);
    });

    it('refuses an archive whose checksum does not match, and explains failures', async () => {
        const workRoot = tempDir();
        const tampered = makeTarGz([{ name: 'trivy', data: Buffer.from('FAKE-TRIVY with extras') }]);
        const result = await ensureTrivy({ workRoot, probe: probe(), download: async () => tampered, platform: 'linux', arch: 'x64', assets });
        expect(result.ok).toBe(false);
        expect(!result.ok && result.error).toMatch(/does not match its published checksum.*It was not used/);
        expect(fs.existsSync(path.join(workRoot, 'trivy'))).toBe(false);

        const offline = await ensureTrivy({ workRoot, probe: probe(), download: async () => { throw new Error('getaddrinfo ENOTFOUND github.com'); }, platform: 'linux', arch: 'x64', assets });
        expect(!offline.ok && offline.error).toMatch(/downloading it failed \(getaddrinfo ENOTFOUND github.com\).*github\.com/);

        const other = await ensureTrivy({ workRoot, probe: probe(), platform: 'aix', arch: 'ppc64' });
        expect(!other.ok && other.error).toMatch(/no Trivy download for this system \(aix-ppc64\)/);
    });
});
