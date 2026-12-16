/**
 * Manual remediation (spec section 11): for a candidate that did not pass, everything a developer needs
 * to fix it on the Renovate branch, without AI:
 *   - why it was stopped, per gate;
 *   - for each blocking vulnerability: which direct dependency pulls it in and the version that fixes it;
 *   - for a failed install/test/build: the failing command and the error lines from its log;
 *   - breaking changes that name APIs the project uses, with the code locations and migration guide;
 *   - the exact steps to reproduce, fix, push and re-check.
 *
 * Written as remediation/evidence-pack.json (machine-readable, spec 12.2 fields) and
 * remediation/remediation-report.md, and appended to the PR comment.
 */
import { LockGraph, PackageManager } from '../impact/lockfile';
import { compareSemver, dependencyPaths, parseSemver } from '../impact/lockfile-diff';
import { ImpactReport } from '../impact/impact-report';
import { BaselineCheck, GateDecision, ValidationGateResult, getsNoPullRequest } from '../reporting/status-policy';
import { CveComparison, Finding } from '../security/cve-delta';

export const EVIDENCE_PACK_VERSION = 1;

export interface VulnerabilityFix {
    id: string;
    severity: string;
    package: string;
    installedVersion: string;
    fixedVersion: string | null;
    title: string;
    /** Chain from a direct dependency, e.g. ['vite', 'esbuild']; empty when not found in the lockfile */
    path: string[];
    suggestion: string;
}

export interface AffectedPackage {
    package: string;
    fromVersion: string | null;
    toVersion: string | null;
    impactStatus: string;
    breakingChanges: { version: string; text: string; apis: string[]; url: string; matched: boolean }[];
    affectedCode: { file: string; line: number; column: number; symbol: string; usage: string; snippet: string }[];
    migrationUrl: string | null;
    compareUrl: string | null;
    recommendedVerification: string[];
}

export interface BranchState {
    /** Open PR of the branch, if any */
    openPr: number | null;
    /** Someone other than Renovate made the latest commit */
    edited: boolean;
}

export interface EvidencePack {
    schemaVersion: typeof EVIDENCE_PACK_VERSION;
    branch: string;
    sha: string;
    baselineSha: string | null;
    /** The development branch Renovate targets */
    baseBranch: string | null;
    /** Looked up for a broken or stale base: decides how the branch can be brought up to date */
    branchState: BranchState | null;
    decision: GateDecision['decision'];
    /**
     * fix: change this branch; retry: a check could not run; fix-dev: the development branch fails the same
     * check; update-branch: the branch started from a broken development commit that has been fixed since
     */
    action: 'fix' | 'retry' | 'fix-dev' | 'update-branch';
    reasons: string[];
    packageManager: PackageManager | null;
    packages: AffectedPackage[];
    vulnerabilities: VulnerabilityFix[];
    validation: {
        status: ValidationGateResult['status'];
        ran: string[];
        failedStep: string | null;
        errorLines: string[];
        /** The same checks on the development branch, when the candidate failed */
        baseline: BaselineCheck | null;
    };
    cveDelta: { status: string; counts: CveComparison['counts']; error?: string };
    reproduce: string[];
    constraints: { allowTestDeletion: false; allowSecurityRuleChanges: false; allowManualLockfileEdit: false };
}

/** A pack is written for every candidate that does not get a PR: BLOCKED, or a check that could not run. */
export function needsRemediation(decision: GateDecision): boolean {
    return getsNoPullRequest(decision);
}

const ERROR_LINE = /\berror\b|\bERR!|\bERR_PNPM_|\bFAIL(ED)?\b|✗|×|✖|Cannot find|not found|Unexpected|Expected|TypeError|ReferenceError|SyntaxError|is not (a function|assignable|exported)|has no exported member|does not provide an export|Failed to resolve|Could not resolve|ELIFECYCLE|exit code [1-9]|Host key verification failed|Permission denied \(publickey|Could not read from remote repository/i;

const SSH_FAILURE = /Host key verification failed|Permission denied \(publickey|ssh:\/\/|git@[\w.-]+:/;

/** Install failed because a dependency is fetched over SSH: explains why and how to fix it */
export function sshFailureHint(errorLines: string[] | undefined, manager: PackageManager | null = null): string[] {
    if (!errorLines?.some(line => SSH_FAILURE.test(line))) return [];
    const example = manager === 'pnpm' ? 'pnpm add -D' : manager === 'npm' ? 'npm install -D' : 'yarn add -D';
    return ['**A dependency is fetched over SSH.** The Jenkins agent has no SSH key for that host, so the install fails there (it works on laptops that have one). '
        + `Change the dependency to an HTTPS address and commit the lockfile, for example \`${example} "git+https://github.com/owner/repo.git#ref"\` for a GitHub repository.${manager === 'npm' || manager === 'pnpm' ? '' : ' Yarn v1 can resolve the `github:` shorthand over SSH.'} `
        + 'The "Prepare" stage lists every such dependency.', ''];
}
const NOISE = /^\s*(at |npm (WARN|notice)|\[exit code)|node_modules[\\/].*\.js:\d+/;

/** The lines of a validation log that explain the failure (deduplicated, capped). */
export function extractErrorLines(log: string, max = 30): string[] {
    const seen = new Set<string>();
    const lines: string[] = [];
    // eslint-disable-next-line no-control-regex
    for (const raw of log.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/)) {
        const line = raw.trimEnd();
        if (!line.trim() || NOISE.test(line) || !ERROR_LINE.test(line)) continue;
        const key = line.trim();
        if (seen.has(key)) continue;
        seen.add(key);
        lines.push(line.length > 300 ? `${line.slice(0, 300)}…` : line);
        if (lines.length >= max) break;
    }
    return lines;
}

/** Highest-version-first list of fixed versions Trivy reports, e.g. '1.8.2, 0.30.0' -> ['1.8.2', '0.30.0'] */
function fixedVersions(finding: Finding): string[] {
    return finding.fixedVersion.split(',').map(v => v.trim()).filter(Boolean);
}

/**
 * The fix to suggest: Trivy lists one per release line ('1.2.6, 0.2.4'). Prefer the lowest fix above the
 * installed version on the same major line, then the lowest fix above it on any line.
 */
export function bestFix(installedVersion: string, fixed: string[]): string | null {
    const installed = installedVersion.split(',').map(v => v.trim()).filter(Boolean).sort(compareSemver).pop() ?? '';
    const current = parseSemver(installed);
    const above = fixed.filter(v => parseSemver(v) && (!current || compareSemver(v, installed) > 0)).sort(compareSemver);
    const sameLine = above.find(v => parseSemver(v)!.major === current?.major);
    return sameLine ?? above[0] ?? fixed[0] ?? null;
}

const ADD: Record<PackageManager, string> = { npm: 'npm install', yarn: 'yarn add', pnpm: 'pnpm add' };
/** Where a transitive version is forced, per package manager */
const OVERRIDE: Record<PackageManager, string> = {
    npm: '"overrides" in package.json',
    yarn: '"resolutions" in package.json',
    pnpm: '"overrides" in pnpm-workspace.yaml (pnpm 10 and newer) or "pnpm": { "overrides" } in package.json'
};

export function vulnerabilityFix(finding: Finding, path: string[], manager: PackageManager | null): VulnerabilityFix {
    const fixed = fixedVersions(finding);
    const target = bestFix(finding.installedVersion, fixed);
    const fixedText = target ?? '';
    const tool = manager ?? 'npm';
    let suggestion: string;
    if (!fixed.length) {
        suggestion = `No fixed version of ${finding.package} exists yet. Replace or remove the dependency that pulls it in${path.length > 1 ? ` (${path[0]})` : ''}, or wait for a fix; until then this update stays blocked.`;
    } else if (path.length <= 1) {
        suggestion = `Update ${finding.package} to ${fixedText} or newer: \`${ADD[tool]} ${finding.package}@${fixedText}\`.`;
    } else {
        suggestion = `${finding.package} comes in through ${path.join(' → ')}. Update ${path[0]} to a version that depends on ${finding.package} ${fixedText} or newer, `
            + `or force the fixed version with ${OVERRIDE[tool]} and run \`${tool} install\` to regenerate the lockfile.`;
    }
    return {
        id: finding.id,
        severity: finding.severity,
        package: finding.package,
        installedVersion: finding.installedVersion,
        fixedVersion: fixed.length ? finding.fixedVersion : null,
        title: finding.title,
        path,
        suggestion
    };
}

/** Shortest chain from a direct dependency to every installed copy of a package. */
export function pathTo(graph: LockGraph | null, packageName: string): string[] {
    if (!graph) return [];
    let best: string[] | null = null;
    for (const [id, chain] of dependencyPaths(graph)) {
        if (graph.nodes.get(id)?.name !== packageName) continue;
        if (!best || chain.length < best.length) best = chain;
    }
    return best ?? [];
}

const REPRODUCE_INSTALL: Record<PackageManager, string> = { npm: 'npm ci', yarn: 'yarn install --frozen-lockfile', pnpm: 'pnpm install --frozen-lockfile' };

export function reproduceCommands(branch: string, manager: PackageManager | null, validation: ValidationGateResult): string[] {
    const tool = manager ?? 'npm';
    const commands = ['git fetch origin', `git checkout ${branch}`, 'git pull', REPRODUCE_INSTALL[tool]];
    const ran = validation.status === 'error' ? [] : validation.ran;
    for (const step of ran) {
        const script = step.match(/ run (\S+)$/)?.[1];
        if (script) commands.push(`${tool} run ${script}`);
    }
    return commands;
}

export function buildEvidencePack(input: {
    branch: string;
    sha: string;
    baselineSha: string | null;
    baseBranch?: string;
    branchState?: BranchState;
    decision: GateDecision;
    impact: ImpactReport | null;
    cve: CveComparison;
    validation: ValidationGateResult;
    validationLog: string;
    candidateGraph: LockGraph | null;
}): EvidencePack {
    const { decision, impact, cve, validation } = input;
    const manager = impact?.packageManager ?? input.candidateGraph?.manager ?? null;

    const findings = new Map((impact?.impactFindings ?? []).map(f => [f.package, f]));
    const packages: AffectedPackage[] = (impact?.dependencies ?? [])
        .filter(d => d.status !== 'NOT_OBSERVED' || d.release?.breakingChanges.length)
        .map(d => {
            const finding = findings.get(d.name);
            const matched = new Set(d.affectedApis);
            return {
                package: d.name,
                fromVersion: d.oldVersion,
                toVersion: d.newVersion,
                impactStatus: d.status,
                breakingChanges: (d.release?.breakingChanges ?? []).map(b => ({
                    version: b.version,
                    text: b.text,
                    apis: b.apis,
                    url: b.url,
                    matched: b.apis.some(api => matched.has(api))
                })),
                affectedCode: finding?.codeReferences ?? [],
                migrationUrl: d.release?.migrationUrl ?? null,
                compareUrl: d.release?.compareUrl ?? null,
                recommendedVerification: finding?.recommendedVerification ?? d.recommendations
            };
        });

    return {
        schemaVersion: EVIDENCE_PACK_VERSION,
        branch: input.branch,
        sha: input.sha,
        baselineSha: input.baselineSha,
        baseBranch: input.baseBranch ?? null,
        branchState: input.branchState ?? null,
        decision: decision.decision,
        action: decision.decision === 'BLOCKED' ? 'fix'
            : decision.baselineProblem === 'dev-broken' ? 'fix-dev'
                : decision.baselineProblem === 'stale' ? 'update-branch'
                    : 'retry',
        reasons: decision.reasons,
        packageManager: manager,
        packages,
        vulnerabilities: cve.blocking.map(f => vulnerabilityFix(f, pathTo(input.candidateGraph, f.package), manager)),
        validation: {
            status: validation.status,
            ran: validation.status === 'error' ? [] : validation.ran,
            failedStep: validation.status === 'failed' ? validation.failedStep : null,
            errorLines: validation.status === 'failed' ? extractErrorLines(input.validationLog) : [],
            baseline: validation.status === 'failed' ? validation.baseline ?? null : null
        },
        cveDelta: { status: cve.status, counts: cve.counts, ...(cve.error ? { error: cve.error } : {}) },
        reproduce: reproduceCommands(input.branch, manager, validation),
        constraints: { allowTestDeletion: false, allowSecurityRuleChanges: false, allowManualLockfileEdit: false }
    };
}

const code = (text: string) => `\`${text.replace(/`/g, "'")}\``;

export interface RemediationLinks {
    /** Jenkins job page, for 'Build with Parameters' */
    jobUrl?: string;
}

export function renderRemediationReport(pack: EvidencePack, links: RemediationLinks = {}): string {
    const lines: string[] = [];
    const base = pack.validation.baseline;

    if (pack.action === 'fix-dev' && base) {
        const sha = (base.head?.sha ?? base.sha).slice(0, 7);
        lines.push('## What to do: fix the development branch', '',
            `${code(pack.validation.failedStep ?? 'The validation')} fails on this branch, and ${code(base.failedStep ?? 'the same check')} fails on the development branch without this update (commit ${code(sha)}). `
            + 'So the failure is not caused by the update, and the update cannot be judged until the development branch passes again.', '',
            'Nothing has to change on this Renovate branch.', '');
        if (base.errorLines?.length) lines.push('Error lines on the development branch:', '', '```text', ...base.errorLines.map(l => l.replace(/```/g, "'''")), '```', '', ...sshFailureHint(base.errorLines, pack.packageManager));
        lines.push('After the development branch is fixed, this branch still starts from the broken commit, so it has to be brought up to date:', '', ...updateBranchSteps(pack));
        lines.push(...recheck(pack, links));
        return lines.join('\n');
    }

    if (pack.action === 'update-branch' && base) {
        lines.push('## What to do: bring the development branch fix into this branch', '',
            `This branch starts from development commit ${code(base.sha.slice(0, 7))}, where ${code(base.failedStep ?? 'the same check')} already failed. `
            + `The development branch has been fixed since (${code(base.head!.sha.slice(0, 7))} passes), but this branch does not contain the fix yet. Renovate only rebases a branch on conflicts, so it stays on the old commit.`, '',
            ...updateBranchSteps(pack));
        lines.push(...recheck(pack, links));
        return lines.join('\n');
    }

    if (pack.action === 'retry') {
        lines.push('## What to do: a check could not run', '',
            'Nothing has to change on this branch. A check failed for a reason outside the update:', '',
            ...pack.reasons.map(r => `- ${r}`), '',
            'Usual causes: Trivy missing on the Jenkins agent or unable to download its database, pnpm or Yarn missing and impossible to install, the Git host or npm registry unreachable, or an expired token. '
            + 'Fix the cause on the agent (or ask the Jenkins administrator); the next run checks the branch again.', '');
        lines.push(...recheck(pack, links));
        return lines.join('\n');
    }

    lines.push('## How to fix this update', '');
    lines.push('Fix it on this branch: Renovate commits as a bot, so it leaves a branch alone once someone else has pushed to it, '
        + 'and Ruckus opens the PR when every check passes.', '');

    let step = 0;
    if (pack.vulnerabilities.length) {
        lines.push(`### ${++step}. Remove the new vulnerabilities`, '',
            '| Severity | CVE | Package | Installed | Fixed in | Comes in through |', '|---|---|---|---|---|---|',
            ...pack.vulnerabilities.map(v => `| ${v.severity} | ${v.id} | ${v.package} | ${v.installedVersion} | ${v.fixedVersion ?? 'no fix yet'} | ${v.path.length > 1 ? v.path.join(' → ') : v.path.length ? 'direct dependency' : '-'} |`),
            '', ...pack.vulnerabilities.map(v => `- **${v.id}**: ${v.suggestion}`), '');
    }

    if (pack.validation.status === 'failed') {
        lines.push(`### ${++step}. Make ${code(pack.validation.failedStep!)} pass`, '');
        if (pack.validation.errorLines.length) {
            lines.push('Error lines from the log:', '', '```text', ...pack.validation.errorLines.map(l => l.replace(/```/g, "'''")), '```', '', ...sshFailureHint(pack.validation.errorLines, pack.packageManager));
        } else {
            lines.push('No error lines were recognised; see `validation.log` in the build artifacts.', '');
        }
    }

    const relevant = pack.packages.filter(p => p.affectedCode.length || p.breakingChanges.some(b => b.matched) || p.migrationUrl);
    if (relevant.length) {
        lines.push(`### ${++step}. Start with the code that uses changed APIs`, '');
        for (const p of relevant) {
            lines.push(`**${p.package}** ${p.fromVersion ?? '?'} → ${p.toVersion ?? '?'}`);
            const matched = p.breakingChanges.filter(b => b.matched);
            for (const b of matched.slice(0, 10)) lines.push(`- ${b.version}: ${b.text}${b.url ? ` ([notes](${b.url}))` : ''}`);
            for (const c of p.affectedCode.slice(0, 20)) lines.push(`- ${code(`${c.file}:${c.line}:${c.column}`)} ${c.usage} ${code(c.symbol)}${c.snippet ? `: ${code(c.snippet.trim().slice(0, 120))}` : ''}`);
            if (p.affectedCode.length > 20) lines.push(`- … and ${p.affectedCode.length - 20} more (see evidence-pack.json)`);
            if (p.migrationUrl) lines.push(`- Migration guide: ${p.migrationUrl}`);
            if (p.compareUrl) lines.push(`- All changes: ${p.compareUrl}`);
            lines.push('');
        }
    }

    lines.push(`### ${++step}. Reproduce and verify locally`, '', '```sh', ...pack.reproduce, '```', '',
        `Change code or package.json, never the lockfile by hand: let ${pack.packageManager === 'pnpm' ? 'pnpm' : 'npm or Yarn'} regenerate it. Do not delete tests or relax security settings to get green.`, '');
    lines.push(`### ${++step}. Push the fix`, '', '```sh',
        'git add -A',
        'git commit -m "fix: <what you changed>"   # with your own Git identity',
        `git push origin ${pack.branch}`, '```', '');
    lines.push(...recheck(pack, links));
    return lines.join('\n');
}

/**
 * How to bring a Renovate branch onto the current development branch. Deleting a branch that has a PR
 * closes the PR, and Renovate treats a closed PR as "skip this version", so that is offered only
 * when the branch has no PR.
 */
export function updateBranchSteps(pack: Pick<EvidencePack, 'branch' | 'baseBranch' | 'branchState'>): string[] {
    const merge = ['```sh', 'git fetch origin', `git checkout ${pack.branch}`, `git merge origin/${pack.baseBranch ?? '<development branch>'}`, `git push origin ${pack.branch}`, '```', ''];
    const rebase = (pr: string) => `Tick the "rebase/retry" checkbox in the description of ${pr}. Renovate rebuilds the branch from the current development branch on its next run.`;
    const remove = ['```sh', `git push origin --delete ${pack.branch}`, '```', ''];
    const keepPr = 'Do not delete the branch or close its PR: Renovate treats a closed PR as "skip this version".';
    const state = pack.branchState;

    if (state?.edited) return ['Someone has committed to this branch, so Renovate no longer rebuilds it. Merge the development branch into it:', '', ...merge];
    if (state?.openPr) return [`${rebase(`PR #${state.openPr}`)} ${keepPr}`, ''];
    if (state) return ['The branch has no PR, so it can simply be deleted: Renovate recreates it from the current development branch on its next run.', '', ...remove];
    return [
        `- **It has a PR:** ${rebase('the PR')} ${keepPr}`,
        '- **No PR, and nobody else has committed to it:** delete it; Renovate recreates it on its next run.', '', ...remove,
        '- **It has your own commits:** merge the development branch into it.', '', ...merge
    ];
}

function recheck(pack: EvidencePack, links: RemediationLinks): string[] {
    const where = links.jobUrl ? `[Build with Parameters](${links.jobUrl.replace(/\/?$/, '/')}build)` : 'Build with Parameters in the Jenkins job';
    return ['### Re-check', '',
        `The next scheduled run checks the branch again. To check it now: ${where}, set ${code('RECHECK_BRANCH')} to ${code(pack.branch)}, and run.`, ''];
}
