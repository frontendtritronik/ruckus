import { spawnSync } from 'child_process';
import { pathToFileURL } from 'url';
import prompts from 'prompts';
import { getSecureToken, saveSecureToken } from '../../core/credentials';
import { loadConfig, updateConfig } from '../../core/config';

export function sonarUrl(value: string): string | null {
    try {
        const url = new URL(value.trim());
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
        return url.toString().replace(/\/+$/, '');
    } catch {
        return null;
    }
}

export function sonarProjectKey(value: string): string | null {
    const key = value.trim();
    return /^[A-Za-z0-9_.:-]+$/.test(key) && /[A-Za-z]/.test(key) ? key : null;
}

function option(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
}

export async function runSonarQubeCommand(args: string[]): Promise<void> {
    const command = args[0];
    if (command === 'init') {
        const existing = loadConfig().sonarqube;
        let rawUrl = option(args, '--url');
        let rawKey = option(args, '--project-key');
        if ((!rawUrl || !rawKey) && !process.stdin.isTTY) {
            throw new Error('Usage: ruckus sonarqube init --url <server-url> --project-key <key>');
        }
        if (!rawUrl) {
            const answer = await prompts({ type: 'text', name: 'url', message: 'SonarQube Server URL:', initial: existing?.url });
            rawUrl = answer.url;
        }
        if (!rawKey) {
            const answer = await prompts({ type: 'text', name: 'key', message: 'SonarQube project key:', initial: existing?.projectKey });
            rawKey = answer.key;
        }
        if (!rawUrl || !rawKey) throw new Error('SonarQube configuration cancelled.');
        const url = sonarUrl(rawUrl);
        const projectKey = sonarProjectKey(rawKey);
        if (!url) throw new Error('SonarQube URL must be an http(s) server URL without credentials, query or fragment.');
        if (!projectKey) throw new Error('Invalid SonarQube project key. Use letters, digits, _, -, . or :.');

        updateConfig({ sonarqube: { url, projectKey } });
        console.log(`SonarQube project ${projectKey} configured at ${url}.`);
        if (process.stdin.isTTY) {
            const answer = await prompts({ type: 'password', name: 'token', message: 'Analysis token for local scans (Enter to skip):' });
            if (answer.token && !saveSecureToken(`sonarqube:${url}`, answer.token)) {
                throw new Error('Could not save the SonarQube token. Set SONAR_TOKEN instead.');
            }
        }
        console.log('Run ruckus sonarqube scan. In CI, set SONAR_TOKEN as a secret.');
        return;
    }

    if (command === 'scan') {
        if (args.length > 2 || (args.length === 2 && args[1] !== '--legacy')) {
            throw new Error('Usage: ruckus sonarqube scan [--legacy]');
        }
        const config = loadConfig().sonarqube;
        if (!config) throw new Error("SonarQube is not configured. Run 'ruckus sonarqube init'.");
        const token = process.env.SONAR_TOKEN || getSecureToken(`sonarqube:${config.url}`);
        if (!token) throw new Error('No SonarQube token. Set SONAR_TOKEN or run ruckus sonarqube init to save one locally.');
        const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
        if (major < 22 || (major === 22 && minor < 12)) {
            throw new Error('@sonar/scan requires Node.js 22.12 or newer.');
        }
        const legacyAuth = args[1] === '--legacy';
        const scannerModule = pathToFileURL(require.resolve('@sonar/scan')).href;
        const script = `import { scan } from ${JSON.stringify(scannerModule)};
const token = process.env.RUCKUS_SONAR_TOKEN;
const options = { 'sonar.projectKey': process.env.RUCKUS_SONAR_PROJECT_KEY };
if (process.env.RUCKUS_SONAR_LEGACY_AUTH === '1') {
    options['sonar.login'] = token;
    options['sonar.scanner.internal.sqVersion'] = process.env.RUCKUS_SONAR_SERVER_VERSION;
    await scan({ serverUrl: process.env.SONAR_HOST_URL, options });
} else {
    await scan({ serverUrl: process.env.SONAR_HOST_URL, token, options });
}`;
        const { SONAR_TOKEN: _ignored, ...baseEnv } = process.env;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd: process.cwd(),
            env: {
                ...baseEnv,
                SONAR_HOST_URL: config.url,
                ...(legacyAuth ? {} : { SONAR_TOKEN: token }),
                RUCKUS_SONAR_TOKEN: token,
                RUCKUS_SONAR_PROJECT_KEY: config.projectKey,
                RUCKUS_SONAR_LEGACY_AUTH: legacyAuth ? '1' : '0',
                RUCKUS_SONAR_SERVER_VERSION: '8.0.0'
            },
            stdio: 'inherit'
        });
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
        return;
    }

    throw new Error("Usage: ruckus sonarqube <init|scan>");
}
