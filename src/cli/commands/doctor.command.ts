// doctor.command.ts
import * as fs from 'fs';
import * as path from 'path';
import { handleError } from '../../core/errors';
import { logger } from '../../core/logger';
import { checkProjectConfig, checkDependencyHealth, checkTypeScriptHealth, checkFrameworkAndTooling, checkProjectStructure, checkRenovateSetup, DoctorStats, checkRuntimeEnv } from '../../core/doctor';
// --- Main Command Entry ---

export function runDoctorCommand(): void {
    console.log('\nruckus doctor - Checking project health...\n');
    
    const cwd = process.cwd();
    const stats: DoctorStats = { passed: 0, warnings: 0, failures: 0 };

    // Try reading ruckus.json safely
    let ruckusConfig = null;
    const configPath = path.join(cwd, 'ruckus.json');
    if (fs.existsSync(configPath)) {
        try {
            ruckusConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            console.log('   [✓] ruckus.json configuration loaded.\n');
            stats.passed++;
        } catch (e) {
            logger.warning('   [!] ruckus.json found, but JSON format is invalid.\n');
            stats.failures++;
        }
    }

    try {
        // 1 & 2. Project, Configuration, Dependency
        const configContext = checkProjectConfig(cwd, stats);

        if (configContext) {
            checkRuntimeEnv(cwd, configContext.pkg, stats);
            
            checkDependencyHealth(configContext.pkg, configContext.detectedLockfile, stats);
            
            // 4. Framework & Tooling 
            checkFrameworkAndTooling(configContext.pkg, stats);
        }

        // 3. TypeScript Health
        checkTypeScriptHealth(cwd, stats);

        // 5. Project Structure 
        checkProjectStructure(cwd, ruckusConfig, stats);

        // 6. Renovate Setup
        checkRenovateSetup(cwd, stats);

        console.log('\nSummary');
        console.log(`  ${stats.passed} passed`);
        console.log(`  ${stats.warnings} warnings`);
        console.log(`  ${stats.failures} failures\n`);
    } catch (error) {
        handleError(error as Error);
    }
}