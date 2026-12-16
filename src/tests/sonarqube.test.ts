import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../core/config';
import { runSonarQubeCommand, sonarProjectKey, sonarUrl } from '../cli/commands/sonarqube.command';

describe('SonarQube command', () => {
    const originalCwd = process.cwd();
    const dirs: string[] = [];

    afterEach(() => {
        process.chdir(originalCwd);
        for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('validates server URLs and project keys before saving', () => {
        expect(sonarUrl(' https://sonar.example.com/sonarqube/ ')).toBe('https://sonar.example.com/sonarqube');
        expect(sonarUrl('https://user:secret@sonar.example.com')).toBeNull();
        expect(sonarUrl('file:///tmp/sonar')).toBeNull();
        expect(sonarProjectKey('team:frontend')).toBe('team:frontend');
        expect(sonarProjectKey('bad key')).toBeNull();
    });

    it('saves the server configuration without writing a token', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruckus-sonar-'));
        dirs.push(dir);
        process.chdir(dir);
        await runSonarQubeCommand(['init', '--url', 'https://sonar.example.com/', '--project-key', 'team:frontend']);
        expect(loadConfig().sonarqube).toEqual({ url: 'https://sonar.example.com', projectKey: 'team:frontend' });
        expect(fs.readFileSync(path.join(dir, 'ruckus.json'), 'utf8')).not.toContain('token');
    });
});
