/**
 * Where the project uses a package: import/require statements in source files (file, line, column,
 * snippet) and package.json scripts that call one of its executables.
 *
 * This finds the package, not the individual APIs; mapping changed APIs to code (TypeScript AST and
 * release notes) is the next step and upgrades POTENTIAL_IMPACT to LIKELY_IMPACT.
 */
import { GrepHit } from './git-source';

export interface CodeReference {
    file: string;
    line: number;
    column: number;
    /** 'import' for source files, 'script' for package.json scripts */
    kind: 'import' | 'script';
    snippet: string;
}

export const SOURCE_PATHSPECS = [
    '*.js', '*.jsx', '*.ts', '*.tsx', '*.mjs', '*.cjs', '*.mts', '*.cts', '*.vue', '*.svelte',
    ':(exclude,glob)**/node_modules/**',
    ':(exclude,glob)**/dist/**',
    ':(exclude,glob)**/build/**',
    ':(exclude,glob)**/coverage/**'
];

/** Lines that may contain a module specifier; filtered precisely in JavaScript afterwards. */
export const IMPORT_GREP_PATTERN = `(from|import|require)[[:space:]]*\\(?[[:space:]]*['"\`]`;

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+|\bexport\s+\*\s+from\s*)(['"`])([^'"`\s]+)\1/g;

/** 'lodash/fp' -> 'lodash', '@scope/pkg/sub' -> '@scope/pkg'; null for relative and absolute paths. */
export function packageOfSpecifier(specifier: string): string | null {
    if (/^[./]/.test(specifier) || /^[a-z]+:/i.test(specifier) && !specifier.startsWith('@')) return null;
    const parts = specifier.split('/');
    if (specifier.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
    return parts[0] || null;
}

/** '@types/react' -> 'react', '@types/babel__core' -> '@babel/core'; null when not a types package. */
export function typedPackage(name: string): string | null {
    if (!name.startsWith('@types/')) return null;
    const bare = name.slice('@types/'.length);
    return bare.includes('__') ? `@${bare.replace('__', '/')}` : bare;
}

const snippetOf = (text: string) => {
    const trimmed = text.trim();
    return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
};

/** Import references per package name, for the given packages only. */
export function importReferences(hits: GrepHit[], packages: string[]): Map<string, CodeReference[]> {
    const wanted = new Map<string, string[]>();
    for (const name of packages) {
        const target = typedPackage(name) ?? name;
        if (!wanted.has(target)) wanted.set(target, []);
        wanted.get(target)!.push(name);
    }

    const result = new Map<string, CodeReference[]>(packages.map(name => [name, []]));
    for (const hit of hits) {
        for (const match of hit.text.matchAll(SPECIFIER)) {
            const pkg = packageOfSpecifier(match[2]!);
            const owners = pkg ? wanted.get(pkg) : undefined;
            if (!owners) continue;
            const column = (match.index ?? 0) + match[0].indexOf(match[1]!) + 1;
            for (const owner of owners) {
                result.get(owner)!.push({ file: hit.file, line: hit.line, column, kind: 'import', snippet: snippetOf(hit.text) });
            }
        }
    }
    for (const refs of result.values()) refs.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    return result;
}

/** package.json scripts that run one of the given executables (whole-word match). */
export function scriptReferences(scripts: Record<string, string> | undefined, executables: string[]): CodeReference[] {
    if (!scripts || executables.length === 0) return [];
    const escaped = executables.map(e => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp(`(^|[\\s;&|(])(?:npx\\s+)?(${escaped.join('|')})(?=$|[\\s;&|)])`);
    return Object.entries(scripts)
        .filter(([, command]) => pattern.test(String(command)))
        .map(([script, command]) => ({ file: 'package.json', line: 0, column: 0, kind: 'script' as const, snippet: `"${script}": "${snippetOf(String(command))}"` }));
}
