/**
 * Minimal npm semver range matching (the node-semver grammar used in package.json):
 * '||' sets, space-separated comparators, ^ ~ > >= < <= =, x-ranges ('1.x', '*', '^6'), hyphen ranges.
 * Returns null for ranges it cannot read (tags, URLs, 'workspace:' ...), so callers can say "not checked"
 * instead of guessing.
 */
import { compareSemver, parseSemver } from './lockfile-diff';

type Op = '>=' | '<' | '>' | '<=' | '=';
interface Comparator { op: Op; version: string; prerelease: boolean }

interface Partial { major?: number; minor?: number; patch?: number; pre: string }

function parsePartial(text: string): Partial | null {
    const match = text.match(/^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
    if (!match) return null;
    const num = (s?: string) => (s === undefined || /^[xX*]$/.test(s) ? undefined : Number(s));
    const major = num(match[1]);
    const minor = major === undefined ? undefined : num(match[2]);
    const patch = minor === undefined ? undefined : num(match[3]);
    return { major, minor, patch, pre: patch === undefined ? '' : (match[4] ?? '') };
}

const v = (major: number, minor: number, patch: number, pre = '') => `${major}.${minor}.${patch}${pre ? `-${pre}` : ''}`;

function expand(op: string, text: string): Comparator[] | null {
    if (text === '' || text === '*' || /^[xX]$/.test(text)) return op === '<' || op === '>' ? [{ op: '<', version: '0.0.0-0', prerelease: false }] : [];
    const p = parsePartial(text);
    if (!p) return null;
    const { major, minor, patch, pre } = p;
    if (major === undefined) return [];
    const lo = v(major, minor ?? 0, patch ?? 0, pre);
    const c = (o: Op, version: string): Comparator => ({ op: o, version, prerelease: !!pre });

    switch (op) {
        case '^':
            if (major > 0 || minor === undefined) return [c('>=', lo), c('<', v(major + 1, 0, 0, '0'))];
            if (minor > 0 || patch === undefined) return [c('>=', lo), c('<', v(0, minor + 1, 0, '0'))];
            return [c('>=', lo), c('<', v(0, 0, patch + 1, '0'))];
        case '~':
            if (minor === undefined) return [c('>=', lo), c('<', v(major + 1, 0, 0, '0'))];
            return [c('>=', lo), c('<', v(major, minor + 1, 0, '0'))];
        case '>':
            if (minor === undefined) return [c('>=', v(major + 1, 0, 0))];
            if (patch === undefined) return [c('>=', v(major, minor + 1, 0))];
            return [c('>', lo)];
        case '>=':
            return [c('>=', lo)];
        case '<':
            return [c('<', patch === undefined ? v(major, minor ?? 0, 0, '0') : lo)];
        case '<=':
            if (minor === undefined) return [c('<', v(major + 1, 0, 0, '0'))];
            if (patch === undefined) return [c('<', v(major, minor + 1, 0, '0'))];
            return [c('<=', lo)];
        default: // '' or '='
            if (minor === undefined) return [c('>=', lo), c('<', v(major + 1, 0, 0, '0'))];
            if (patch === undefined) return [c('>=', lo), c('<', v(major, minor + 1, 0, '0'))];
            return [c('=', lo)];
    }
}

function parseSet(set: string): Comparator[] | null {
    let text = set.trim().replace(/([<>=~^]+)\s+/g, '$1');
    const hyphen = text.match(/^(\S+)\s+-\s+(\S+)$/);
    if (hyphen) {
        const from = expand('>=', hyphen[1]!);
        const to = expand('<=', hyphen[2]!);
        return from && to ? [...from, ...to] : null;
    }
    const result: Comparator[] = [];
    for (const token of text.split(/\s+/).filter(Boolean)) {
        const match = token.match(/^(\^|~>?|>=|<=|>|<|=)?(.*)$/)!;
        const op = (match[1] ?? '').replace('~>', '~');
        const comparators = expand(op, match[2]!);
        if (!comparators) return null;
        result.push(...comparators);
    }
    return result;
}

function test(c: Comparator, version: string): boolean {
    const cmp = compareSemver(version, c.version);
    switch (c.op) {
        case '>=': return cmp >= 0;
        case '>': return cmp > 0;
        case '<': return cmp < 0;
        case '<=': return cmp <= 0;
        default: return cmp === 0;
    }
}

/** true / false, or null when the range or version cannot be read. */
export function satisfies(version: string, range: string): boolean | null {
    const parsed = parseSemver(version);
    if (!parsed) return null;
    const sets = range.split('||').map(parseSet);
    if (sets.some(s => s === null)) return null;
    const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    return (sets as Comparator[][]).some(set => {
        if (!set.every(c => test(c, version))) return false;
        if (!parsed.prerelease) return true;
        // A prerelease only matches a comparator that names the same version with a prerelease
        return set.some(c => c.prerelease && c.version.startsWith(`${base}-`));
    });
}
