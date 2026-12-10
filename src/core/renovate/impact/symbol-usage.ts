/**
 * Which exports of a package the project uses, and where: parsed with the TypeScript compiler API
 * (also for .js/.jsx and the <script> blocks of .vue/.svelte), so line, column and snippet are exact.
 *
 *   import { create } from 'lib'        -> symbol 'create' (every use of the binding is reported)
 *   import lib from 'lib'; lib.get()    -> symbol 'get'
 *   import * as lib from 'lib'          -> symbol 'get' for lib.get
 *   const { a } = require('lib')        -> symbol 'a'
 *   <Icon />                            -> symbol 'Icon' (kind 'jsx')
 */
import * as ts from 'typescript';
import { packageOfSpecifier, typedPackage } from './source-usage';

export type UsageKind = 'import' | 'call' | 'jsx' | 'type' | 'reference';

export interface SymbolUsage {
    package: string;
    /** Exported name used: 'create', 'get' for lib.get, '*' when only the module is loaded */
    symbol: string;
    /** As written in the code, e.g. 'axios.get' or 'create' */
    expression: string;
    file: string;
    line: number;
    column: number;
    kind: UsageKind;
    snippet: string;
}

interface Binding {
    package: string;
    /** Exported name, or 'default' / '*' for default and namespace imports */
    exported: string;
}

const MAX_SNIPPET = 160;

function scriptKind(file: string): ts.ScriptKind {
    if (/\.tsx$/i.test(file)) return ts.ScriptKind.TSX;
    if (/\.(jsx)$/i.test(file)) return ts.ScriptKind.JSX;
    if (/\.(js|mjs|cjs)$/i.test(file)) return ts.ScriptKind.JS;
    return ts.ScriptKind.TS;
}

/** <script> blocks of .vue / .svelte files, with the line they start on (0-based). */
export function scriptBlocks(file: string, text: string): { code: string; lineOffset: number; lang: 'ts' | 'js' }[] {
    if (!/\.(vue|svelte)$/i.test(file)) return [{ code: text, lineOffset: 0, lang: /\.[mc]?tsx?$/i.test(file) ? 'ts' : 'js' }];
    const blocks: { code: string; lineOffset: number; lang: 'ts' | 'js' }[] = [];
    const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    for (const match of text.matchAll(pattern)) {
        const start = (match.index ?? 0) + match[0].indexOf('>') + 1;
        blocks.push({
            code: match[2]!,
            lineOffset: text.slice(0, start).split('\n').length - 1,
            lang: /lang\s*=\s*["']ts["']/i.test(match[1]!) ? 'ts' : 'js'
        });
    }
    return blocks;
}

/** Package a module specifier belongs to, if it is one of 'wanted' (or its @types package is). */
function owners(specifier: string, wanted: Map<string, string[]>): string[] {
    const pkg = packageOfSpecifier(specifier);
    return pkg ? wanted.get(pkg) ?? [] : [];
}

export function findSymbolUsages(files: { file: string; text: string }[], packages: string[]): SymbolUsage[] {
    const wanted = new Map<string, string[]>();
    for (const name of packages) {
        const target = typedPackage(name) ?? name;
        if (!wanted.has(target)) wanted.set(target, []);
        wanted.get(target)!.push(name);
    }

    const usages: SymbolUsage[] = [];
    for (const { file, text } of files) {
        for (const block of scriptBlocks(file, text)) {
            const kind = block.lang === 'ts' && /\.vue$|\.svelte$/i.test(file) ? ts.ScriptKind.TS : scriptKind(file);
            const source = ts.createSourceFile(file, block.code, ts.ScriptTarget.Latest, true, kind);
            const lines = block.code.split(/\r?\n/);
            const bindings = new Map<string, Binding[]>();
            const declarations = new Set<ts.Node>();

            const record = (pkgs: string[], symbol: string, expression: string, node: ts.Node, usageKind: UsageKind) => {
                const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
                const raw = (lines[pos.line] ?? '').trim();
                for (const pkg of pkgs) {
                    usages.push({
                        package: pkg, symbol, expression, file,
                        line: pos.line + 1 + block.lineOffset,
                        column: pos.character + 1,
                        kind: usageKind,
                        snippet: raw.length > MAX_SNIPPET ? `${raw.slice(0, MAX_SNIPPET - 1)}…` : raw
                    });
                }
            };
            const bind = (local: ts.Identifier, pkgs: string[], exported: string) => {
                declarations.add(local);
                bindings.set(local.text, pkgs.map(p => ({ package: p, exported })));
            };

            // Pass 1: imports, re-exports and require() bindings
            const collect = (node: ts.Node): void => {
                if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
                    const pkgs = owners(node.moduleSpecifier.text, wanted);
                    if (pkgs.length) {
                        const clause = node.importClause;
                        if (!clause) record(pkgs, '*', node.moduleSpecifier.text, node, 'import');
                        if (clause?.name) bind(clause.name, pkgs, 'default');
                        const named = clause?.namedBindings;
                        if (named && ts.isNamespaceImport(named)) bind(named.name, pkgs, '*');
                        if (named && ts.isNamedImports(named)) {
                            for (const el of named.elements) {
                                const exported = (el.propertyName ?? el.name).text;
                                bind(el.name, pkgs, exported);
                                record(pkgs, exported, exported, el, 'import');
                            }
                        }
                    }
                } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
                    const pkgs = owners(node.moduleSpecifier.text, wanted);
                    if (pkgs.length) {
                        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
                            for (const el of node.exportClause.elements) record(pkgs, (el.propertyName ?? el.name).text, el.name.text, el, 'import');
                        } else {
                            record(pkgs, '*', node.moduleSpecifier.text, node, 'import');
                        }
                    }
                } else if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!) &&
                    ((ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
                    const pkgs = owners((node.arguments[0] as ts.StringLiteral).text, wanted);
                    if (pkgs.length) {
                        const parent = node.parent;
                        if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
                            bind(parent.name, pkgs, '*');
                        } else if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
                            for (const el of parent.name.elements) {
                                if (!ts.isIdentifier(el.name)) continue;
                                const exported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
                                bind(el.name, pkgs, exported);
                                record(pkgs, exported, exported, el, 'import');
                            }
                        } else {
                            record(pkgs, '*', (node.arguments[0] as ts.StringLiteral).text, node, 'import');
                        }
                    }
                }
                ts.forEachChild(node, collect);
            };
            collect(source);
            if (bindings.size === 0) continue;

            // Pass 2: every use of those bindings (shadowing by local variables is not tracked)
            const visit = (node: ts.Node): void => {
                if (ts.isIdentifier(node) && !declarations.has(node) && bindings.has(node.text)) {
                    const parent = node.parent;
                    const isPropertyName = (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
                        (ts.isPropertyAssignment(parent) && parent.name === node) ||
                        ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isBindingElement(parent) ||
                        (ts.isJsxAttribute(parent) && parent.name === node);
                    if (!isPropertyName) {
                        for (const binding of bindings.get(node.text)!) {
                            const viaObject = binding.exported === 'default' || binding.exported === '*';
                            let target: ts.Node = node;
                            let symbol = binding.exported;
                            let expression = node.text;
                            if (viaObject && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
                                target = parent;
                                symbol = parent.name.text;
                                expression = `${node.text}.${parent.name.text}`;
                            }
                            const host = target.parent;
                            const usageKind: UsageKind =
                                (ts.isCallExpression(host) || ts.isNewExpression(host)) && host.expression === target ? 'call'
                                    : (ts.isJsxOpeningElement(host) || ts.isJsxSelfClosingElement(host)) && host.tagName === target ? 'jsx'
                                        : ts.isTypeReferenceNode(host) || ts.isExpressionWithTypeArguments(host) || ts.isTypeQueryNode(host) || ts.isQualifiedName(host) ? 'type'
                                            : 'reference';
                            record([binding.package], symbol, expression, node, usageKind);
                        }
                    }
                }
                ts.forEachChild(node, visit);
            };
            visit(source);
        }
    }
    return usages.sort((a, b) => a.package.localeCompare(b.package) || a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
}

/** Exported names used, per package. */
export function usedSymbols(usages: SymbolUsage[], pkg: string): Set<string> {
    return new Set(usages.filter(u => u.package === pkg && u.symbol !== '*').map(u => u.symbol));
}
