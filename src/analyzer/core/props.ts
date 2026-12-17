import ts from 'typescript';
import type { PropKind, PropModel, PropShapeField } from '../../model/component-model.js';
import { linesOf, type ComponentFunction } from './ast-utils.js';
import * as fs from 'node:fs';
import { resolveWithin, type ModuleReach } from '../module-resolver.js';

/** Local `interface X {}` / `type X = {}` declarations as field lists. */
export function collectLocalTypeShapes(sourceFile: ts.SourceFile): Map<string, PropShapeField[]> {
  const shapes = new Map<string, PropShapeField[]>();
  for (const stmt of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      shapes.set(stmt.name.text, membersToFields(stmt.members));
    } else if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
      shapes.set(stmt.name.text, membersToFields(stmt.type.members));
    }
  }
  return shapes;
}

export function membersToFields(members: ts.NodeArray<ts.TypeElement>): PropShapeField[] {
  const fields: PropShapeField[] = [];
  for (const member of members) {
    if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
      fields.push({
        name: member.name.text,
        type: member.type ? member.type.getText() : 'string',
        required: !member.questionToken,
      });
    }
  }
  return fields;
}

/**
 * Members of the props type: an inline type literal, or a reference to a local
 * interface / type-literal alias (with the members of local `extends` bases). An imported
 * props type is followed only as far as the mode's `reach` allows: Basic stays in the
 * component file, Intermediate follows relative paths, Advanced also aliases. Returns
 * undefined when the type cannot be resolved syntactically (generics, utility types).
 */
export function resolvePropsTypeMembers(
  typeNode: ts.TypeNode,
  sourceFile: ts.SourceFile,
  reach: ModuleReach,
  depth = 0
): readonly ts.TypeElement[] | undefined {
  if (ts.isTypeLiteralNode(typeNode)) return typeNode.members;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const targetName = typeNode.typeName.text;
    // `import type { TableProps } from '@/types/table'`: look in that project file
    const imported = depth < 3 ? importedDeclarationFile(sourceFile, targetName, reach) : undefined;
    if (imported) {
      return resolvePropsTypeMembers(
        ts.factory.createTypeReferenceNode(imported.name),
        imported.file,
        reach,
        depth + 1
      );
    }
    for (const stmt of sourceFile.statements) {
      if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === targetName) {
        // `interface InputProps extends BaseProps { … }`: local bases contribute their members
        const inherited = (stmt.heritageClauses ?? [])
          .flatMap((clause) => clause.types)
          .flatMap((base) =>
            ts.isIdentifier(base.expression) && base.expression.text !== targetName
              ? (resolvePropsTypeMembers(ts.factory.createTypeReferenceNode(base.expression.text), sourceFile, reach, depth + 1) ?? [])
              : []
          );
        if (inherited.length === 0) return stmt.members;
        const own = new Set(stmt.members.map((m) => m.name?.getText()));
        return [...inherited.filter((m) => !own.has(m.name?.getText())), ...stmt.members];
      }
      if (
        ts.isTypeAliasDeclaration(stmt) &&
        stmt.name.text === targetName &&
        ts.isTypeLiteralNode(stmt.type)
      ) {
        return stmt.type.members;
      }
    }
  }
  return undefined;
}

export interface ClassifiedProp {
  kind: PropKind;
  fields?: PropShapeField[];
  unionLiterals?: string[];
}

/**
 * Shape-aware classification used by Intermediate and Advanced: primitives, callbacks,
 * string-literal unions, object/array shapes from local types. Everything else is
 * 'unsupported' and reported through `onUnsupported`.
 */
export function classifyPropShape(
  typeNode: ts.TypeNode | undefined,
  localTypes: Map<string, PropShapeField[]>
): ClassifiedProp {
  if (!typeNode) return { kind: 'primitive' };

  if (
    typeNode.kind === ts.SyntaxKind.StringKeyword ||
    typeNode.kind === ts.SyntaxKind.NumberKeyword ||
    typeNode.kind === ts.SyntaxKind.BooleanKeyword
  ) {
    return { kind: 'primitive' };
  }

  if (ts.isFunctionTypeNode(typeNode)) return { kind: 'function' };

  // A string is a valid ReactNode, so these props take a text sample like a string prop
  if (ts.isTypeReferenceNode(typeNode) && /^(?:React\.)?ReactNode$/.test(typeNode.typeName.getText())) {
    return { kind: 'primitive' };
  }

  if (ts.isUnionTypeNode(typeNode)) {
    const literals: string[] = [];
    for (const part of typeNode.types) {
      if (ts.isLiteralTypeNode(part) && ts.isStringLiteral(part.literal)) {
        literals.push(part.literal.text);
      }
    }
    if (literals.length > 0) return { kind: 'union', unionLiterals: literals };
  }

  const arrayElement = ts.isArrayTypeNode(typeNode)
    ? typeNode.elementType
    : ts.isTypeReferenceNode(typeNode) &&
        ts.isIdentifier(typeNode.typeName) &&
        typeNode.typeName.text === 'Array'
      ? (typeNode.typeArguments?.[0] ?? null)
      : undefined;
  if (arrayElement !== undefined) {
    if (arrayElement && ts.isTypeLiteralNode(arrayElement)) {
      return { kind: 'array', fields: membersToFields(arrayElement.members) };
    }
    if (
      arrayElement &&
      ts.isTypeReferenceNode(arrayElement) &&
      ts.isIdentifier(arrayElement.typeName)
    ) {
      return { kind: 'array', fields: localTypes.get(arrayElement.typeName.text) };
    }
    return { kind: 'array' };
  }

  if (ts.isTypeLiteralNode(typeNode)) {
    return { kind: 'object', fields: membersToFields(typeNode.members) };
  }

  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const fields = localTypes.get(typeNode.typeName.text);
    if (fields) return { kind: 'object', fields };
  }

  return { kind: 'unsupported' };
}

/**
 * Syntax-only classification used by Basic: looks at the type node's kind only, without
 * resolving shapes or literal members.
 */
export function classifyPropSyntax(typeNode: ts.TypeNode): PropKind {
  switch (typeNode.kind) {
    case ts.SyntaxKind.StringKeyword:
    case ts.SyntaxKind.NumberKeyword:
    case ts.SyntaxKind.BooleanKeyword:
      return 'primitive';
    case ts.SyntaxKind.FunctionType:
      return 'function';
    case ts.SyntaxKind.ArrayType:
      return 'array';
    case ts.SyntaxKind.TypeLiteral:
      return 'object';
    case ts.SyntaxKind.UnionType:
      return 'union';
    default:
      return 'unsupported';
  }
}

/** Shape-aware props extraction (Intermediate/Advanced). */
export function extractShapedProps(
  fnNode: ComponentFunction,
  localTypes: Map<string, PropShapeField[]>,
  onUnsupported: (propName: string, typeText: string) => void,
  reach: ModuleReach
): PropModel[] {
  const firstParam = fnNode.parameters[0];
  if (!firstParam?.type) return [];

  const members = resolvePropsTypeMembers(firstParam.type, fnNode.getSourceFile(), reach) ?? [];
  const props: PropModel[] = [];
  // Members declared in another file (imported props type) refer to that file's own types
  const declaring = members[0]?.getSourceFile();
  if (declaring && declaring !== fnNode.getSourceFile()) {
    const merged = new Map(localTypes);
    for (const [name, fields] of collectLocalTypeShapes(declaring)) if (!merged.has(name)) merged.set(name, fields);
    localTypes = merged;
  }

  for (const member of members) {
    if (!ts.isPropertySignature(member) || !ts.isIdentifier(member.name)) continue;
    const typeNode = member.type;
    const classified = classifyPropShape(typeNode, localTypes);
    if (classified.kind === 'unsupported' && typeNode) {
      onUnsupported(member.name.text, typeNode.getText());
    }
    props.push({
      name: member.name.text,
      type: typeNode ? typeNode.getText() : 'unknown',
      required: !member.questionToken,
      kind: classified.kind,
      fields: classified.fields,
      unionLiterals: classified.unionLiterals,
      lines: linesOf(member),
    });
  }

  return props;
}

/** The project file and exported name behind `import { X } from './types'`, when X is imported. */
function importedDeclarationFile(
  sourceFile: ts.SourceFile,
  localName: string,
  reach: ModuleReach
): { file: ts.SourceFile; name: string } | undefined {
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const spec = bindings.elements.find((e) => e.name.text === localName);
    if (!spec) continue;
    const resolved = resolveWithin(reach, stmt.moduleSpecifier.text, sourceFile.fileName);
    if (!resolved || /\.d\.ts$/.test(resolved)) return undefined;
    try {
      const text = fs.readFileSync(resolved, 'utf-8');
      const file = ts.createSourceFile(resolved, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      return { file, name: spec.propertyName?.text ?? localName };
    } catch {
      return undefined;
    }
  }
  return undefined;
}
