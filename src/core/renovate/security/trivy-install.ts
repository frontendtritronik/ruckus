/**
 * Makes Trivy available to the Jenkins job without an administrator: when it is not on PATH, a pinned
 * release is downloaded from GitHub, checked against the SHA-256 built in below, and kept in the job's
 * workspace (.ruckus/trivy/<version>/). Nothing is run before its checksum matches.
 *
 * Upgrading Trivy: change TRIVY_VERSION and copy the matching lines of the release's
 * trivy_<version>_checksums.txt into TRIVY_ASSETS.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { trivyVersion } from './trivy';

export const TRIVY_VERSION = '0.77.0';

/** Release archives per Node.js platform-arch, with their SHA-256 from trivy_0.77.0_checksums.txt */
export const TRIVY_ASSETS: Record<string, { file: string; sha256: string }> = {
    'win32-x64': { file: 'trivy_0.77.0_windows-64bit.zip', sha256: 'a9edb7f1fa8cc1617368dc9012a949448f37e0649f3995028bf15d0915115ceb' },
    'linux-x64': { file: 'trivy_0.77.0_Linux-64bit.tar.gz', sha256: 'c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6' },
    'linux-arm64': { file: 'trivy_0.77.0_Linux-ARM64.tar.gz', sha256: 'fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595' },
    'darwin-x64': { file: 'trivy_0.77.0_macOS-64bit.tar.gz', sha256: '80418b41b3371b2013a28d438f6051e0d430ba6619a71efb4bcb423b367fdfd7' },
    'darwin-arm64': { file: 'trivy_0.77.0_macOS-ARM64.tar.gz', sha256: '83a0ed9b360e31c07b9bdfed3dadea01136f83fbe3b7f6f57112b2aa033783c5' }
};

export function trivyDownloadUrl(file: string): string {
    return `https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/${file}`;
}

export type TrivyResolution =
    | { ok: true; executable: string; version: string; source: 'option' | 'path' | 'cached' | 'downloaded'; location?: string }
    | { ok: false; error: string };

export interface EnsureTrivyOptions {
    /** The job's work folder (.ruckus); the download goes to <workRoot>/trivy/<version> */
    workRoot: string;
    /** --trivy <path>: use exactly this executable, never download */
    explicit?: string;
    platform?: string;
    arch?: string;
    /** Version of a Trivy executable, or null when it does not run (tests replace it) */
    probe?: (executable: string) => string | null;
    download?: (url: string) => Promise<Buffer>;
    /** Tests only: archives with their own checksums */
    assets?: Record<string, { file: string; sha256: string }>;
    log?: (message: string) => void;
}

const sha256 = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

async function httpDownload(url: string): Promise<Buffer> {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

export async function ensureTrivy(options: EnsureTrivyOptions): Promise<TrivyResolution> {
    const probe = options.probe ?? ((executable: string) => trivyVersion(executable));
    const log = options.log ?? (() => {});

    if (options.explicit) {
        const version = probe(options.explicit);
        return version
            ? { ok: true, executable: options.explicit, version, source: 'option' }
            : { ok: false, error: `Trivy not found at '${options.explicit}'.` };
    }

    // An administrator's installation wins
    const onPath = probe('trivy');
    if (onPath) return { ok: true, executable: 'trivy', version: onPath, source: 'path' };

    const key = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
    const asset = (options.assets ?? TRIVY_ASSETS)[key];
    if (!asset) {
        return { ok: false, error: `not on PATH, and Ruckus has no Trivy download for this system (${key}). Install Trivy on the agent (README > Jenkins Automation for Renovate > Step 1b).` };
    }

    const windows = key.startsWith('win32');
    const dir = path.join(options.workRoot, 'trivy', TRIVY_VERSION);
    const executable = path.join(dir, windows ? 'trivy.exe' : 'trivy');
    const stamp = path.join(dir, 'trivy.sha256');

    // Reuse the earlier download only if the binary is unchanged since it was verified
    if (fs.existsSync(executable) && fs.existsSync(stamp) && sha256(fs.readFileSync(executable)) === fs.readFileSync(stamp, 'utf-8').trim()) {
        const version = probe(executable);
        if (version) return { ok: true, executable, version, source: 'cached', location: dir };
    }

    const url = trivyDownloadUrl(asset.file);
    log(`Trivy is not on PATH; downloading Trivy ${TRIVY_VERSION} from ${url}`);
    let archive: Buffer;
    try {
        archive = await (options.download ?? httpDownload)(url);
    } catch (error) {
        return { ok: false, error: `not on PATH, and downloading it failed (${(error as Error).message}). The agent needs HTTPS access to github.com, or install Trivy on the agent (README > Step 1b).` };
    }
    const actual = sha256(archive);
    if (actual !== asset.sha256) {
        return { ok: false, error: `the downloaded ${asset.file} does not match its published checksum (expected ${asset.sha256}, got ${actual}). It was not used.` };
    }

    let binary: Buffer;
    try {
        binary = windows ? extractFromZip(archive, 'trivy.exe') : extractFromTarGz(archive, 'trivy');
    } catch (error) {
        return { ok: false, error: `could not unpack ${asset.file}: ${(error as Error).message}` };
    }

    fs.mkdirSync(dir, { recursive: true });
    const temporary = `${executable}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, binary, { mode: 0o755 });
    fs.renameSync(temporary, executable);
    fs.writeFileSync(stamp, `${sha256(binary)}\n`);

    const version = probe(executable);
    if (!version) return { ok: false, error: `downloaded Trivy ${TRIVY_VERSION} to ${dir}, but it does not run on this agent.` };
    return { ok: true, executable, version, source: 'downloaded', location: dir };
}

/** One file from a zip archive (stored or deflated; no zip64), its CRC checked. */
export function extractFromZip(zip: Buffer, name: string): Buffer {
    let end = -1;
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) {
        if (zip.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new Error('not a zip file');
    const count = zip.readUInt16LE(end + 10);
    let offset = zip.readUInt32LE(end + 16);
    for (let n = 0; n < count; n++) {
        if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('damaged zip directory');
        const method = zip.readUInt16LE(offset + 10);
        const crc = zip.readUInt32LE(offset + 16);
        const compressedSize = zip.readUInt32LE(offset + 20);
        const size = zip.readUInt32LE(offset + 24);
        const nameLength = zip.readUInt16LE(offset + 28);
        const extraLength = zip.readUInt16LE(offset + 30);
        const commentLength = zip.readUInt16LE(offset + 32);
        const local = zip.readUInt32LE(offset + 42);
        const entry = zip.toString('utf-8', offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + extraLength + commentLength;
        if (path.posix.basename(entry) !== name) continue;

        if (compressedSize === 0xffffffff || size === 0xffffffff) throw new Error('zip64 archives are not supported');
        if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('damaged zip entry');
        const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const data = zip.subarray(start, start + compressedSize);
        const file = method === 0 ? Buffer.from(data) : method === 8 ? zlib.inflateRawSync(data) : null;
        if (!file) throw new Error(`unsupported zip compression method ${method}`);
        if (file.length !== size || zlib.crc32(file) !== crc) throw new Error(`${name} in the zip is damaged`);
        return file;
    }
    throw new Error(`${name} not found in the archive`);
}

/** One regular file from a .tar.gz archive (ustar, GNU and PAX headers). */
export function extractFromTarGz(archive: Buffer, name: string): Buffer {
    const tar = zlib.gunzipSync(archive);
    let offset = 0;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every(byte => byte === 0)) break;
        const field = (start: number, length: number) => header.toString('utf-8', start, start + length).replace(/\0.*$/s, '');
        const size = parseInt(field(124, 12).trim() || '0', 8);
        const type = field(156, 1) || '0';
        const prefix = field(345, 155);
        const entry = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
        const data = offset + 512;
        if (type === '0' && path.posix.basename(entry) === name) return Buffer.from(tar.subarray(data, data + size));
        offset = data + Math.ceil(size / 512) * 512;
    }
    throw new Error(`${name} not found in the archive`);
}
