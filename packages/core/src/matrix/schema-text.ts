import { SchemaAST as AST, type Schema as S } from 'effect';

/**
 * @internal The name a declaration goes by: the `title` or `identifier` given to it, else Effect's
 * own (`Date`, `Option`).
 */
export function declarationName(ast: AST.AST): string {
  const { title, identifier, representation, expected } = (ast.annotations ?? {}) as Record<
    string,
    unknown
  >;
  const id = (representation as { id?: unknown } | undefined)?.id;
  // `effect/schema/Date`
  const known = typeof id === 'string' ? id.slice(id.lastIndexOf('/') + 1) : undefined;
  const name = [title, identifier, known, expected].find((value) => typeof value === 'string');
  return (name as string | undefined) ?? 'a declared type without a name';
}

const expectationOf = (check: AST.Check<unknown>): string =>
  (check.annotations?.expected as string | undefined) ?? 'a filter';

function textOf(ast: AST.AST): string {
  const optional = (part: AST.AST) => (AST.isOptional(part) ? '?' : '');
  switch (ast._tag) {
    case 'Declaration': {
      // One with an encoding (a class) says what it is made of there.
      const parameters = ast.encoding ? [] : ast.typeParameters.map(schemaTextOf);
      return declarationName(ast) + (parameters.length > 0 ? `<${parameters.join(', ')}>` : '');
    }
    case 'Objects': {
      const fields = [
        ...ast.propertySignatures.map(
          ({ name, type }) => `readonly ${String(name)}${optional(type)}: ${schemaTextOf(type)}`,
        ),
        ...ast.indexSignatures.map(
          ({ parameter, type }) =>
            `readonly [x: ${schemaTextOf(parameter)}]: ${schemaTextOf(type)}`,
        ),
      ];
      return fields.length > 0 ? `{ ${fields.join('; ')} }` : '{}';
    }
    case 'Arrays': {
      if (ast.elements.length === 0 && ast.rest.length === 1) {
        return `ReadonlyArray<${ast.rest.map(schemaTextOf).join()}>`;
      }
      const items = [
        ...ast.elements.map((item) => schemaTextOf(item) + optional(item)),
        ...ast.rest.map((item) => `...${schemaTextOf(item)}[]`),
      ];
      return `readonly [${items.join(', ')}]`;
    }
    case 'Union':
      return ast.types.map(schemaTextOf).join(' | ');
    case 'Literal':
      return typeof ast.literal === 'string' ? JSON.stringify(ast.literal) : String(ast.literal);
    // Not followed: a recursive schema has no end.
    case 'Suspend':
      return '...';
    default:
      return ast._tag.toLowerCase();
  }
}

/**
 * The type of a schema's node as TypeScript writes it, with what the type does not say in
 * parentheses: its checks, and what it is encoded as.
 */
function schemaTextOf(ast: AST.AST): string {
  const encoded = ast.encoding?.[ast.encoding.length - 1]?.to;
  const notes = [
    ...(ast.checks ?? []).map(expectationOf),
    ...(encoded ? [`encoded as ${schemaTextOf(encoded)}`] : []),
  ];
  return textOf(ast) + (notes.length > 0 ? ` (${notes.join(', ')})` : '');
}

/** @internal A schema for a message: `{ readonly at: Date }` (Effect 4 schemas do not print). */
export const schemaText = (schema: S.Constraint): string => schemaTextOf(schema.ast);
