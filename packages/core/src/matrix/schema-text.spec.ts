import { Schema as S, SchemaTransformation } from 'effect';
import { describe, expect, test } from 'vitest';
import { declarationName, schemaText } from './schema-text.js';

type Tree = { readonly children: ReadonlyArray<Tree> };
const Tree: S.Codec<Tree> = S.Struct({ children: S.Array(S.suspend(() => Tree)) });

class Point extends S.Class<Point>('Point')({ x: S.Number }) {}

describe('schemaText: a schema for a message', () => {
  test.each<[string, S.Constraint]>([
    ['string', S.String],
    ['unknown', S.Unknown],
    ['Date', S.Date],
    ['{}', S.Struct({})],
    [
      '{ readonly a: string; readonly b?: number | undefined; readonly c?: boolean }',
      S.Struct({ a: S.String, b: S.optional(S.Number), c: S.optionalKey(S.Boolean) }),
    ],
    ['{ readonly [x: string]: number }', S.Record(S.String, S.Number)],
    ['ReadonlyArray<string>', S.Array(S.String)],
    ['readonly [string, number?]', S.Tuple([S.String, S.optionalKey(S.Number)])],
    ['readonly [string, ...number[]]', S.TupleWithRest(S.Tuple([S.String]), [S.Number])],
    ['"a" | 1 | null', S.NullOr(S.Literals(['a', 1]))],
    ['Option<string>', S.Option(S.String)],
    ['number (a value greater than 1)', S.Number.check(S.isGreaterThan(1))],
    ['string (a filter)', S.String.check(S.makeFilter(() => true))],
    [
      'number (encoded as string (a filter))',
      S.String.check(S.makeFilter(() => true)).pipe(
        S.decodeTo(
          S.Number,
          SchemaTransformation.transform({ decode: Number, encode: (n) => String(n) }),
        ),
      ),
    ],
    ['Point (encoded as { readonly x: number })', Point],
    ['{ readonly children: ReadonlyArray<...> }', Tree],
  ])('%s', (text, schema) => {
    expect(schemaText(schema)).toBe(text);
  });
});

describe('declarationName', () => {
  test.each<[string, S.Constraint]>([
    ['Date', S.Date],
    ['Birthday', S.Date.annotate({ identifier: 'Birthday' })],
    ['A day', S.Date.annotate({ identifier: 'Birthday', title: 'A day' })],
    ['a Map of ours', S.instanceOf(Map, { expected: 'a Map of ours' })],
    ['a declared type without a name', S.instanceOf(Map)],
  ])('%s', (name, schema) => {
    expect(declarationName(schema.ast)).toBe(name);
  });
});
