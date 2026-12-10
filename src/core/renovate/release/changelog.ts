/**
 * Release-note text handling: splitting a CHANGELOG.md into version sections, finding the entries
 * that describe breaking changes, and pulling API names out of them.
 */

export interface VersionSection {
    version: string;
    /** Heading line plus body */
    text: string;
    /** GitHub anchor of the heading (best effort), for links */
    anchor: string;
}

const VERSION_HEADING = /^\s*\[?(?:[\w@/.-]+@)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;

/** GitHub's heading anchor: lower-case, punctuation removed, spaces to dashes. */
export function headingAnchor(heading: string): string {
    return heading.trim().toLowerCase().replace(/[^\w\- ]+/g, '').replace(/ /g, '-');
}

export function parseChangelog(markdown: string): VersionSection[] {
    const lines = markdown.split(/\r?\n/);
    const sections: VersionSection[] = [];
    let current: { version: string; level: number; lines: string[]; anchor: string } | null = null;
    let inFence = false;

    const flush = () => {
        if (current) sections.push({ version: current.version, text: current.lines.join('\n').trim(), anchor: current.anchor });
        current = null;
    };

    for (const line of lines) {
        if (/^\s*```/.test(line)) inFence = !inFence;
        const heading = inFence ? null : line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
            const level = heading[1]!.length;
            const version = heading[2]!.match(VERSION_HEADING)?.[1];
            if (version) {
                flush();
                current = { version, level, lines: [line], anchor: headingAnchor(heading[2]!) };
                continue;
            }
            // A heading at the same or a higher level than the version heading ends the section
            if (current && level <= current.level) flush();
        }
        current?.lines.push(line);
    }
    flush();
    return sections;
}

export interface BreakingItem {
    text: string;
    apis: string[];
}

const BREAKING_HEADING = /breaking|major changes|incompatib|removals?\b|removed/i;
const EXPLICIT = /\bBREAKING\b|breaking change/i;
const KEYWORDS = /\b(remov(e|ed|es|al)|renam(e|ed|es)|no longer|drop(ped|s)? support|dropped|replaced (by|with)|deprecat\w*)\b/i;
/** 'type(scope)!: subject' (release notes made of pull-request titles) */
const CONVENTIONAL = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*/;
/** Conventional-commit types that never change the published API */
const INTERNAL_TYPES = new Set(['chore', 'doc', 'docs', 'ci', 'test', 'tests', 'build', 'style', 'refactor']);
/** Scopes for repository tooling and documentation, not the published package */
const INTERNAL_SCOPES = /^(docs?|site|website|scripts?|ci|build|deps|deps-dev|dev|tests?|e2e|examples?|readme|repo|github|workflows?|lint|release|tools?|tooling|infra|playground|bench(marks?)?|storybook|changesets?|copilot|request-review)$/i;

/**
 * Entries describing breaking changes. 'strict' (minor/patch updates) only accepts explicit markers:
 * a "Breaking"/"Major Changes" heading or the word BREAKING. 'loose' (major updates) also accepts
 * entries that say something was removed, renamed, dropped, replaced or deprecated.
 */
export function breakingItems(text: string, mode: 'strict' | 'loose'): BreakingItem[] {
    const items: BreakingItem[] = [];
    let underBreakingHeading = false;
    let parentBreaking = false;
    let inFence = false;

    for (const raw of text.split(/\r?\n/)) {
        if (/^\s*```/.test(raw)) { inFence = !inFence; continue; }
        if (inFence) continue;
        const heading = raw.match(/^#{1,6}\s+(.*)$/);
        if (heading) {
            underBreakingHeading = BREAKING_HEADING.test(heading[1]!) && !/unstable/i.test(heading[1]!);
            parentBreaking = false;
            continue;
        }
        const bullet = raw.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/);
        const body = (bullet ? bullet[2]! : raw).trim().replace(/^>\s*/, '');
        if (!body || /made their first contribution|^\*\*Full Changelog\*\*/i.test(body)) continue;
        const nested = !!bullet && bullet[1]!.length >= 2;
        const content = body.replace(/^\*\*[^*]+\*\*:?\s*/, '').replace(/^\[[^\]]*\]\s*/, '');
        const conventional = content.match(CONVENTIONAL);
        if (conventional && (INTERNAL_TYPES.has(conventional[1]!.toLowerCase()) || INTERNAL_SCOPES.test(conventional[2] ?? ''))) {
            if (!nested) parentBreaking = false;
            continue;
        }
        const apis = extractApis(body);
        const explicit = EXPLICIT.test(body) || !!conventional?.[3];
        // Notes about opt-in unstable features don't apply unless they name an API (then matching decides)
        if (/\bunstable\b/i.test(body) && apis.length === 0) {
            if (!nested) parentBreaking = false;
            continue;
        }
        // A pull-request title saying "remove"/"rename" is breaking only when it names what changed
        const keyword = mode === 'loose' && KEYWORDS.test(body) && (!conventional || apis.length > 0);

        const breaking: boolean = underBreakingHeading || explicit || keyword || (nested && parentBreaking);
        if (!nested) parentBreaking = breaking;
        if (breaking && (bullet || underBreakingHeading)) {
            const clean = sanitizeNote(body);
            items.push({ text: clean.length > 300 ? `${clean.slice(0, 299)}…` : clean, apis });
        }
    }
    return items;
}

/**
 * Makes a release-note line safe to repost in a PR comment: drops the "by @user in <PR url>" suffix of
 * generated notes, puts remaining @mentions and bare #123 references in code spans (so nobody is
 * notified and nothing links to this repository's issues), and unwraps relative links.
 */
export function sanitizeNote(text: string): string {
    const withoutSuffix = text
        .replace(/\s+by @[\w-]+(?:\[bot\])?(?:,? (?:and )?@[\w-]+(?:\[bot\])?)* in (https:\/\/\S+)$/, ' ($1)')
        .replace(/\[([^\]]+)\]\((?!https?:)[^)]*\)/g, '$1');
    // Leave existing code spans alone
    return withoutSuffix.split(/(`[^`]*`)/).map(part => part.startsWith('`') ? part : part
        .replace(/(^|[\s(])@([A-Za-z0-9][\w-]*(?:\[bot\]|\/[\w.-]+)?)/g, '$1`@$2`')
        .replace(/(^|[\s(])#(\d+)\b/g, '$1`#$2`')).join('');
}

const STOP = new Set(['true', 'false', 'null', 'undefined', 'this', 'new', 'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'npm', 'yarn', 'pnpm', 'node', 'any', 'string', 'number', 'boolean', 'object', 'void']);

const pascal = (kebab: string) => kebab.split('-').map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('');

/**
 * API names mentioned in code spans: `create()` -> create, `axios.create` -> axios.create,
 * `<Link mask>` -> Link, `circle-check` -> circle-check and CircleCheck (icon/component names).
 */
export function extractApis(text: string): string[] {
    const apis = new Set<string>();
    for (const match of text.matchAll(/`([^`]+)`/g)) {
        let span = match[1]!.trim();
        if (/\.(m?[jt]sx?|json|md|html?|css|d\.ts|ya?ml)$/i.test(span) || /^[@/.~]|^https?:/.test(span) || span.includes('/')) continue;
        if (span.includes('*')) continue; // a pattern such as `flip-*` names no single API
        if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(span)) {
            apis.add(span);
            apis.add(pascal(span));
            continue;
        }
        span = span.replace(/^<\/?/, '').replace(/^new\s+/, '');
        const chain = span.match(/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/)?.[0];
        // The name must be the whole span or be followed by a call, generics, props or an index
        const next = chain ? span.charAt(chain.length) : '';
        if (!chain || chain.length < 2 || STOP.has(chain) || (next && !/[\s(<[,;]/.test(next))) continue;
        apis.add(chain);
    }
    return [...apis];
}

/** First and last part of each API chain, for matching against used export names. */
export function apiNames(api: string): string[] {
    const parts = api.split('.');
    return [...new Set([parts[0]!, parts.at(-1)!])];
}

/** First link whose text or URL mentions a migration or upgrade guide. */
export function findMigrationLink(text: string): string | null {
    for (const match of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s)>\]]+)/g)) {
        const label = match[1] ?? '';
        const url = match[2] ?? match[3] ?? '';
        if (/migrat|upgrad/i.test(label) || /migrat|upgrad/i.test(url)) return url;
    }
    return null;
}
