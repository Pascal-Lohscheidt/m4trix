import {
  type SchemaAST as AST,
  Duration,
  Effect,
  Option,
  Redacted,
  Result,
  Schema as S,
  SchemaTransformation,
} from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  decodeGiven,
  decodeJson,
  decodeWire,
  describedJson,
  jsonCodecOf,
  pathOf,
  REDACTED_ON_THE_WIRE,
  redactedIn,
  unstorableIn,
  wireCodecOf,
} from './json-codec.js';
import { toValidationIssues } from './validation-issue.js';

const at = new Date('2026-01-02T03:04:05.000Z');
const iso = '2026-01-02T03:04:05.000Z';
/** A `Date` without a JSON form, unlike `S.Date`. */
const RawDate = S.instanceOf(Date, { identifier: 'RawDate' });

class Point extends S.Class<Point>('Point')({ x: S.Number, since: S.optional(S.Date) }) {}

type Counted = { readonly n: number; readonly next: Counted | null };
type CountedJson = { readonly n: string; readonly next: CountedJson | null };
const Counted: S.Codec<Counted, CountedJson> = S.Struct({
  n: S.NumberFromString,
  next: S.NullOr(S.suspend(() => Counted)),
});
type Tree = { readonly at?: Date | undefined; readonly children: ReadonlyArray<Tree> };
const Tree: S.Codec<Tree> = S.Struct({
  children: S.Array(S.suspend(() => Tree)),
  at: S.optional(S.Date),
});
type Plain = { readonly children: ReadonlyArray<Plain> };
const Plain: S.Codec<Plain> = S.Struct({ children: S.Array(S.suspend(() => Plain)) });

/** `value` as JSON text gives it back: what it was written as, and then read. */
const written = (schema: S.Constraint, value: unknown): unknown => {
  const encoded = Result.getOrThrow(jsonCodecOf(schema).encode(value));
  return encoded === undefined ? undefined : JSON.parse(JSON.stringify(encoded));
};
const read = (schema: S.Constraint, json: unknown): unknown =>
  Result.getOrThrow(decodeJson(schema, json));
const issuesOf = (result: Result.Result<unknown, S.SchemaError>) =>
  Result.isFailure(result) ? toValidationIssues(result.failure) : 'decoded';

describe('pathOf', () => {
  test('joins fields with dots and indexes in brackets; the root is empty', () => {
    expect(pathOf('', 'user')).toBe('user');
    expect(pathOf('user', 'id')).toBe('user.id');
    expect(pathOf('tags', 1)).toBe('tags[1]');
    expect(pathOf('', 0)).toBe('[0]');
  });
});

describe('the JSON form: written as JSON, read back to an equal value', () => {
  test.each<[string, S.Constraint, unknown, unknown]>([
    ['a Date: its ISO string', S.Date, at, iso],
    ['Option', S.Option(S.Date), Option.some(at), { _tag: 'Some', value: iso }],
    ['Option, none', S.Option(S.Date), Option.none(), { _tag: 'None' }],
    ['a bigint: its digits', S.BigInt, 12n, '12'],
    ['a Map: its entries', S.ReadonlyMap(S.String, S.Date), new Map([['a', at]]), [['a', iso]]],
    ['a Set: its items', S.ReadonlySet(S.BigInt), new Set([1n]), ['1']],
    ['bytes: base64', S.Uint8Array, new Uint8Array([1, 2, 255]), 'AQL/'],
    ['a Duration', S.Duration, Duration.seconds(1), { _tag: 'Millis', value: 1000 }],
    ['a Result', S.Result(S.Date, S.String), Result.succeed(at), { _tag: 'Success', success: iso }],
    ['a number', S.Number, 1.5, 1.5],
    ['NaN', S.Number, Number.NaN, 'NaN'],
    ['Infinity', S.Number, Number.POSITIVE_INFINITY, 'Infinity'],
    ['-Infinity, checked', S.Number.check(S.isLessThan(0)), Number.NEGATIVE_INFINITY, '-Infinity'],
    ['a bigint literal', S.Literal(1n), 1n, '1'],
    ['a class', Point, new Point({ x: 1, since: at }), { x: 1, since: iso }],
    ['a transformation', S.NumberFromString, 2, '2'],
    ['a transformation to a Date', S.DateFromString, at, iso],
    ['a tuple', S.Tuple([S.String, S.Date]), ['a', at], ['a', iso]],
    [
      'a tuple with a rest',
      S.TupleWithRest(S.Tuple([S.Date]), [S.BigInt]),
      [at, 1n, 2n],
      [iso, '1', '2'],
    ],
    ['a record', S.Record(S.String, S.Date), { a: at }, { a: iso }],
    [
      'a recursive schema',
      Tree,
      { children: [{ children: [], at }] },
      { children: [{ children: [], at: iso }] },
    ],
    [
      'a recursive schema that transforms',
      Counted,
      { n: 1, next: { n: 2, next: null } },
      { n: '1', next: { n: '2', next: null } },
    ],
    ['a declaration that is JSON', S.Json, { a: [1, null] }, { a: [1, null] }],
    ['a union of declarations', S.Union([S.Date, S.Null]), at, iso],
    // JSON text holds the JSON form too, however deep the text is.
    [
      'JSON in a text',
      S.fromJsonString(S.Struct({ at: S.Date, any: S.optional(S.Unknown) })),
      { at },
      `{"at":"${iso}"}`,
    ],
    [
      'an optional JSON text',
      S.Struct({ a: S.optionalKey(S.fromJsonString(S.Date)) }),
      { a: at },
      { a: `"${iso}"` },
    ],
    [
      'JSON in a text in a text',
      S.fromJsonString(S.fromJsonString(S.NumberFromString)),
      2,
      JSON.stringify('"2"'),
    ],
    [
      'base64 of JSON',
      S.StringFromBase64.pipe(
        S.decodeTo(S.fromJsonString(S.Struct({ at: S.Date })), SchemaTransformation.passthrough()),
      ),
      { at },
      btoa(`{"at":"${iso}"}`),
    ],
    [
      'JSON in a text, transformed',
      S.fromJsonString(S.Struct({ at: S.Date })).pipe(
        S.decodeTo(
          S.Date,
          SchemaTransformation.transform({
            decode: (box) => box.at,
            encode: (date) => ({ at: date }),
          }),
        ),
      ),
      at,
      `{"at":"${iso}"}`,
    ],
  ])('%s', (_label, schema, value, json) => {
    expect(written(schema, value)).toEqual(json);
    expect(read(schema, json)).toEqual(value);
  });

  test('is compiled once per schema', () => {
    const Payload = S.Struct({ at: S.Date });

    expect(jsonCodecOf(Payload)).toBe(jsonCodecOf(Payload));
  });

  test('what the schema leaves open passes as it is, also beside parts that need the codec', () => {
    const Used = S.Struct({ at: S.Date, output: S.Unknown, any: S.Any });
    const output = { at, gone: undefined, list: [new Map()] };

    const encoded = Result.getOrThrow(jsonCodecOf(Used).encode({ at, output, any: undefined }));

    expect(encoded).toEqual({ at: iso, output, any: undefined });
    expect((encoded as { output: unknown }).output).toBe(output);
  });

  test('a declaration without a JSON form passes as it is too', () => {
    expect(
      Result.getOrThrow(jsonCodecOf(S.Struct({ at: RawDate, n: S.Date })).encode({ at, n: at })),
    ).toEqual({ at, n: iso });
    expect(Result.getOrThrow(jsonCodecOf(S.Symbol).encode(Symbol.iterator))).toBe(Symbol.iterator);
  });

  test('next to text in a union a number or a bigint keeps no text form: it could not be told apart', () => {
    const Id = S.Union([S.String, S.Number, S.BigInt, S.Literal(5n)]);

    expect(Result.getOrThrow(jsonCodecOf(Id).encode(Number.NaN))).toBeNaN();
    expect(Result.getOrThrow(jsonCodecOf(Id).encode(5n))).toBe(5n);
    expect(read(Id, 'NaN')).toBe('NaN');
    expect(read(Id, '12')).toBe('12');
    // Also when the text is in a union of its own, or the JSON of something else.
    const Nested = S.Union([S.Number, S.NullOr(S.Union([S.Date, S.Boolean]))]);
    expect(Result.getOrThrow(jsonCodecOf(Nested).encode(Number.NaN))).toBeNaN();
    const Encoded = S.Union([S.Number, S.DateFromString]);
    expect(Result.getOrThrow(jsonCodecOf(Encoded).encode(Number.NaN))).toBeNaN();
    // Without text next to it, it has one.
    expect(written(S.NullOr(S.Union([S.Number, S.Boolean])), Number.NaN)).toBe('NaN');
    expect(read(S.Union([S.BigInt, S.Struct({ a: S.String })]), '12')).toBe(12n);
  });

  test('S.Redacted reads a secret in clear and is never written', () => {
    const Login = S.Struct({ password: S.Redacted(S.String) });

    const login = read(Login, { password: 'hunter2' }) as typeof Login.Type;
    const encoded = jsonCodecOf(Login).encode(login);

    expect(Redacted.value(login.password)).toBe('hunter2');
    expect(issuesOf(encoded)).toEqual([
      { path: 'password', message: expect.stringContaining('a redacted value is never written') },
    ]);
    expect(Result.isFailure(encoded) && encoded.failure.message).not.toContain('hunter2');
    // Explicitly asked for: the secret is encoded (the wiring check refuses it in durable events).
    expect(written(S.RedactedFromValue(S.String), Redacted.make('hunter2'))).toBe('hunter2');
  });
});

describe('bytes, durations and results as parts of something', () => {
  // Their readers know what 0.18 wrote as well, which must not make them optional parts.
  test.each<[string, S.Constraint, unknown, unknown]>([
    [
      'values of a record',
      S.Record(S.String, S.Uint8Array),
      { a: new Uint8Array([1]) },
      { a: 'AQ==' },
    ],
    [
      'keys of a map',
      S.ReadonlyMap(S.Duration, S.Number),
      new Map([[Duration.millis(5), 1]]),
      [[{ _tag: 'Millis', value: 5 }, 1]],
    ],
    [
      'the first item of a tuple',
      S.Tuple([S.Result(S.String, S.String), S.Boolean]),
      [Result.succeed('a'), true],
      [{ _tag: 'Success', success: 'a' }, true],
    ],
  ])('%s', (_name, schema, value, json) => {
    expect(written(schema, value)).toEqual(json);
    expect(read(schema, json)).toEqual(value);
  });
});

describe('a union: a value comes back as the member it was', () => {
  const bytes = new Uint8Array([1, 2, 255]);

  test.each<[string, S.Constraint]>([
    ['text first', S.Union([S.String, S.Uint8Array])],
    ['bytes first', S.Union([S.Uint8Array, S.String])],
    ['in a union of its own', S.Union([S.String, S.NullOr(S.Uint8Array)])],
  ])('bytes next to text are the list of them, any text stays text (%s)', (_name, schema) => {
    expect(written(schema, bytes)).toEqual([1, 2, 255]);
    expect(read(schema, [1, 2, 255])).toEqual(bytes);
    // All of these are base64.
    for (const text of ['', 'test', 'AQL/']) {
      expect(read(schema, written(schema, text))).toBe(text);
    }
  });

  test('bytes next to anything else stay base64', () => {
    for (const other of [S.Null, S.ReadonlyMap(S.String, S.String), S.Struct({ a: S.String })]) {
      const schema = S.Union([other, S.Uint8Array]);
      expect(written(schema, bytes)).toBe('AQL/');
      expect(read(schema, 'AQL/')).toEqual(bytes);
    }
  });

  test.each<[string, S.Constraint]>([
    ['text first', S.Union([S.String, S.Date])],
    ['the date first', S.Union([S.Date, S.String])],
    ['in a union of its own', S.Union([S.String, S.NullOr(S.Date)])],
  ])('next to text only what a Date writes is read as one (%s)', (_name, schema) => {
    expect(read(schema, written(schema, at))).toEqual(at);
    // `new Date()` takes all of these.
    for (const text of ['7', '2026-01-02', 'March 7', 'invoice 12']) {
      expect(read(schema, written(schema, text))).toBe(text);
    }
  });

  test('without text next to it a Date is read from any date', () => {
    expect(read(S.NullOr(S.Date), '2026-01-02')).toEqual(new Date('2026-01-02'));
    // Also when the same schema stands next to text elsewhere.
    const schema = S.Struct({ mixed: S.Union([S.Date, S.String]), at: S.Date });
    expect(read(schema, { mixed: '2026-01-02', at: '2026-01-02' })).toEqual({
      mixed: '2026-01-02',
      at: new Date('2026-01-02'),
    });
  });

  test('a secret next to text is still read as a secret', () => {
    const schema = S.Union([S.Redacted(S.String), S.String]);
    expect(read(schema, 'hunter2')).toEqual(Redacted.make('hunter2'));
  });

  test('a number keeps its text form next to what is never text, and only there', () => {
    const Id = S.Union([S.Number, S.Null]);
    const schema = S.Struct({ alone: Id, mixed: S.Union([Id, S.String]) });
    expect(written(schema, { alone: Number.NaN, mixed: 'NaN' })).toEqual({
      alone: 'NaN',
      mixed: 'NaN',
    });
    expect(read(schema, { alone: 'NaN', mixed: 'NaN' })).toEqual({
      alone: Number.NaN,
      mixed: 'NaN',
    });
    expect(written(S.Union([S.Number, S.Option(S.String)]), Number.NaN)).toBe('NaN');
  });

  test.each<[string, S.Constraint]>([
    ['a field that may be undefined', S.Struct({ error: S.UndefinedOr(S.String) })],
    ['an open field', S.Struct({ error: S.Unknown })],
    ['bytes', S.Struct({ error: S.Uint8Array })],
    ['a duration', S.Struct({ error: S.Duration })],
  ])('a member with %s does not take a value without the field', (_name, first) => {
    const schema = S.Struct({ outcome: S.Union([first, S.Struct({ at: S.Date })]) });
    expect(written(schema, { outcome: { at } })).toEqual({ outcome: { at: iso } });
    expect(read(schema, { outcome: { at: iso } })).toEqual({ outcome: { at } });
  });

  const Outcome = S.Union([
    S.Struct({ value: S.Unknown }),
    S.Struct({ error: S.String, hint: S.UndefinedOr(S.String) }),
  ]);

  test.each<[string, unknown, unknown]>([
    ['nothing', { value: undefined }, {}],
    ['all of it', { error: 'no', hint: 'ask' }, { error: 'no', hint: 'ask' }],
    ['but a key of its own', { error: 'no', hint: undefined }, { error: 'no' }],
  ])('what a member left out does not make it another one (written: %s)', (_name, value, json) => {
    // Alone, in a list with others, and inside of a member that leaves something out as well.
    const Nested = S.Union([S.Struct({ of: Outcome, n: S.Unknown }), S.Struct({ of: Outcome })]);
    expect(written(Outcome, value)).toEqual(json);
    expect(read(Outcome, json)).toEqual(value);
    expect(read(S.Array(Outcome), [{}, json, { value: 1 }])).toEqual([
      { value: undefined },
      value,
      { value: 1 },
    ]);
    expect(read(Nested, { of: json })).toEqual(
      Object.keys(json as object).length === 2 ? { of: value } : { of: value, n: undefined },
    );
    expect(read(Nested, { of: json, n: 1 })).toEqual({ of: value, n: 1 });
  });

  test('a field the schema no longer has does not make it another one', () => {
    const before = { error: 'no', hint: 'ask', code: 5 };
    expect(read(Outcome, before)).toEqual({ error: 'no', hint: 'ask' });
    expect(read(Outcome, { value: 1, code: 5 })).toEqual({ value: 1 });
    expect(read(Outcome, { code: 5 })).toEqual({ value: undefined });
  });

  test('a list of small numbers is not taken for the bytes of 0.18', () => {
    const schema = S.Union([S.Uint8Array, S.Array(S.Int)]);
    expect(read(schema, written(schema, [4, 2]))).toEqual([4, 2]);
    expect(read(schema, written(schema, bytes))).toEqual(bytes);
    expect(read(S.Union([S.Uint8Array, S.Array(S.String)]), [1, 2, 255])).toEqual(bytes);
  });

  test('null for an optional argument is no reason to take another member', () => {
    const note = S.optional(S.String);
    const schema = S.Union([
      S.Struct({ value: S.Unknown, note }),
      S.Struct({ error: S.String, note }),
    ]);
    expect(read(schema, { error: 'no', note: null })).toEqual({ error: 'no' });
  });

  test('in a recursive union', () => {
    type Tree = { readonly value: unknown } | { readonly left: Tree; readonly right: Tree };
    const Tree: S.Codec<Tree> = S.suspend(() =>
      S.Union([S.Struct({ value: S.Unknown }), S.Struct({ left: Tree, right: Tree })]),
    );
    const tree: Tree = {
      left: { value: undefined },
      right: { left: { value: 1 }, right: { value: 2 } },
    };
    expect(written(Tree, tree)).toEqual({
      left: {},
      right: { left: { value: 1 }, right: { value: 2 } },
    });
    expect(read(Tree, written(Tree, tree))).toEqual(tree);
  });

  test('a model is told of each member once', () => {
    const { schema } = S.toJsonSchemaDocument(describedJson(Outcome));
    expect(schema).toMatchObject({
      anyOf: [
        { properties: { value: {} } },
        {
          properties: { error: { type: 'string' }, hint: { type: 'string' } },
          required: ['error'],
        },
      ],
    });
    expect(schema.anyOf).toHaveLength(2);
  });

  test('a tagged union names the field that is wrong once', () => {
    const Part = S.Union([
      S.Struct({ type: S.Literal('call'), n: S.Number, input: S.Unknown }),
      S.Struct({ type: S.Literal('text'), text: S.String }),
    ]);
    const failed = decodeWire(S.Array(Part), [{ type: 'call', n: 'x' }], { errors: 'all' });
    expect(Result.isFailure(failed) && failed.failure.message).toBe(
      'Expected number\n  at [0]["n"]',
    );
  });
});

describe('fields that may be absent', () => {
  const Optional = S.Struct({
    a: S.optional(S.Number),
    b: S.optionalKey(S.Date),
    c: S.UndefinedOr(S.String),
    d: S.Number.pipe(S.withDecodingDefaultType(Effect.succeed(3))),
    e: S.OptionFromOptional(S.String),
  });

  test('undefined is left out of the JSON, never null', () => {
    expect(written(Optional, { a: undefined, c: undefined, d: 1, e: Option.none() })).toEqual({
      d: 1,
    });
  });

  test.each([
    ['missing', {}],
    ['null', { a: null, b: null, c: null, d: null, e: null }],
  ])('%s is read as absent', (_label, json) => {
    expect(read(Optional, json)).toStrictEqual({ c: undefined, d: 3, e: Option.none() });
  });

  test('a null the schema knows stays null', () => {
    const Nullable = S.Struct({
      a: S.optional(S.NullOr(S.Date)),
      b: S.optionalKey(S.Unknown),
      c: S.optional(S.suspend(() => S.Null)),
    });

    expect(read(Nullable, { a: null, b: null, c: null })).toEqual({ a: null, b: null, c: null });
  });

  test('a missing or null required field is an issue', () => {
    const Required = S.Struct({ n: S.Number, at: S.Date, big: S.BigInt, o: S.Option(S.String) });

    expect(issuesOf(decodeJson(Required, {}, { errors: 'all' }))).toEqual(
      ['n', 'at', 'big', 'o'].map((path) => ({ path, message: 'Missing key' })),
    );
    expect(issuesOf(decodeJson(Required, { n: null }))).toEqual([
      { path: 'n', message: 'Expected number' },
    ]);
  });

  test('a required field whose type takes undefined may be missing', () => {
    expect(read(S.Struct({ v: S.Unknown, w: S.Void, x: S.Any }), {})).toEqual({
      v: undefined,
      w: undefined,
      x: undefined,
    });
  });

  type Linked = { readonly n: number; readonly next?: Linked };
  const Linked: S.Codec<Linked> = S.Struct({
    n: S.Number,
    next: S.optionalKey(S.suspend(() => Linked)),
  });
  type Chain = { readonly n: number; readonly next: Chain | undefined };
  const Chain: S.Codec<Chain> = S.Struct({
    n: S.Number,
    next: S.suspend(() => S.UndefinedOr(Chain)),
  });

  test.each<[string, S.Constraint, unknown]>([
    ['an optional key', Linked, { n: 1, next: { n: 2 } }],
    ['undefined', Chain, { n: 1, next: { n: 2, next: undefined } }],
  ])('a recursive schema that ends with %s', (_name, schema, value) => {
    expect(written(schema, value)).toEqual({ n: 1, next: { n: 2 } });
    expect(read(schema, { n: 1, next: { n: 2 } })).toStrictEqual(value);
    expect(unstorableIn(schema)).toBeUndefined();
    const { definitions } = S.toJsonSchemaDocument(describedJson(schema));
    expect(Object.values(definitions)).toEqual([expect.objectContaining({ required: ['n'] })]);
  });

  test('an optional item of a tuple may be missing', () => {
    expect(read(S.Tuple([S.String, S.optionalKey(S.Date)]), ['a'])).toEqual(['a']);
  });
});

describe('what core 0.18 stored on Effect 3 and Effect 4 writes otherwise', () => {
  const Old = S.Struct({
    bytes: S.optional(S.Uint8Array),
    took: S.optionalKey(S.Duration),
    end: S.optional(S.Result(S.Date, S.String)),
  });

  test.each<[string, unknown, unknown]>([
    ['bytes: the list of them', { bytes: [1, 2, 255] }, { bytes: new Uint8Array([1, 2, 255]) }],
    ['milliseconds', { took: { _tag: 'Millis', millis: 90 } }, { took: Duration.millis(90) }],
    ['nanoseconds', { took: { _tag: 'Nanos', nanos: '90' } }, { took: Duration.nanos(90n) }],
    ['an endless duration', { took: { _tag: 'Infinity' } }, { took: Duration.infinity }],
    ['Either, right', { end: { _tag: 'Right', right: iso } }, { end: Result.succeed(at) }],
    ['Either, left', { end: { _tag: 'Left', left: 'no' } }, { end: Result.fail('no') }],
  ])('%s', (_label, json, value) => {
    expect(read(Old, json)).toEqual(value);
    // Written as Effect 4 does, and read again.
    expect(read(Old, written(Old, value))).toEqual(value);
  });

  test.each([
    [{ bytes: [1, 'x'] }],
    [{ bytes: [256] }],
    [{ bytes: [-1] }],
    [{ took: 90 }],
    [{ took: null, end: 'Right' }],
  ])('%j is neither', (json) => {
    expect(Result.isFailure(decodeJson(Old, json))).toBe(true);
  });
});

describe('transforms: whether JSON of the schema may decode to something else', () => {
  test.each<[string, S.Constraint]>([
    ['a struct of primitives', S.Struct({ text: S.String, n: S.Number, ok: S.Boolean })],
    ['checks', S.Struct({ text: S.NonEmptyString, n: S.Int.check(S.isGreaterThan(0)) })],
    [
      'optional fields, arrays, tuples and records',
      S.Struct({
        a: S.optional(S.String),
        list: S.Array(S.Struct({ x: S.Literal('x') })),
        pair: S.Tuple([S.String, S.Number]),
        rest: S.TupleWithRest(S.Tuple([S.String]), [S.Number]),
        record: S.Record(S.String, S.Number),
      }),
    ],
    ['unions and literals', S.Union([S.Literal('a'), S.Struct({ kind: S.Literal('b') }), S.Null])],
    ['unknown and any', S.Struct({ u: S.Unknown, a: S.Any })],
    ['template literals', S.Struct({ t: S.TemplateLiteral(['id-', S.Number]) })],
    ['a recursive schema', Plain],
  ])('false for %s', (_label, schema) => {
    expect(jsonCodecOf(schema).transforms).toBe(false);
  });

  test.each<[string, S.Constraint]>([
    ['a transformation', S.NumberFromString],
    ['a Date', S.Struct({ at: S.Date })],
    ['a nested transformation', S.Struct({ list: S.Array(S.Struct({ n: S.NumberFromString })) })],
    ['one in a tuple rest', S.TupleWithRest(S.Tuple([S.String]), [S.NumberFromString])],
    ['one in a tuple element', S.Tuple([S.NumberFromString])],
    ['one in a record', S.Record(S.String, S.NumberFromString)],
    ['one in a union', S.Union([S.String, S.NumberFromString])],
    ['an Option', S.Option(S.String)],
    ['a class', Point],
    ['a declaration without a JSON form', RawDate],
    ['a checked transformation', S.NumberFromString.check(S.isGreaterThan(0))],
    ['a default', S.Struct({ n: S.Number.pipe(S.withDecodingDefaultType(Effect.succeed(0))) })],
    ['a renamed key', S.Struct({ n: S.Number }).pipe(S.encodeKeys({ n: 'N' }))],
    ['a recursive schema that transforms', Counted],
    ['one behind a suspension', S.Struct({ inner: S.suspend(() => Counted) })],
  ])('true for %s', (_label, schema) => {
    expect(jsonCodecOf(schema).transforms).toBe(true);
  });
});

describe('decodeJson: what the store holds', () => {
  const Text = S.Struct({ text: S.String, nested: S.optional(S.Struct({ n: S.Number })) });

  test('a value of a schema that does not transform is returned as it is, not copied', () => {
    const stored = Object.freeze({ text: 'hi' });

    expect(read(Text, stored)).toBe(stored);
  });

  test('fields the schema does not know are stripped, in a copy', () => {
    const stored = { text: 'hi', removed: 1, nested: { n: 1, old: true } };

    const decoded = read(Text, stored);

    expect(decoded).toStrictEqual({ text: 'hi', nested: { n: 1 } });
    expect(stored).toHaveProperty('removed');
  });

  test('is deterministic, and lists every issue when asked', () => {
    const Payload = S.Struct({ at: S.Date, list: S.Array(S.String) });

    expect(read(Payload, { at: iso, list: [] })).toEqual(read(Payload, { at: iso, list: [] }));
    const failed = decodeJson(Payload, { at: 'soon', list: [1, 'a', 2] }, { errors: 'all' });
    expect(Result.isFailure(failed) && failed.failure._tag).toBe('SchemaError');
    expect(issuesOf(failed)).toEqual([
      { path: 'at', message: 'Expected a valid Date' },
      { path: 'list[0]', message: 'Expected string' },
      { path: 'list[2]', message: 'Expected string' },
    ]);
  });
});

describe('decodeWire: data from outside, which arrives as JSON', () => {
  const Strings = S.Struct({ b64: S.StringFromBase64, uri: S.StringFromUriComponent });
  const Numbers = S.Struct({ n: S.FiniteFromString });

  test('is decoded first, also when it would pass as a value of the type (string codecs)', () => {
    expect(Result.getOrThrow(decodeWire(Strings, { b64: 'aGk=', uri: 'a%20b' }))).toEqual({
      b64: 'hi',
      uri: 'a b',
    });
  });

  test('one that does not decode but is a value of the type is taken (without unknown fields)', () => {
    expect(Result.getOrThrow(decodeWire(Numbers, { n: 5, extra: true }))).toEqual({ n: 5 });
    expect(Result.getOrThrow(decodeWire(S.Struct({ at: S.Date }), { at }))).toEqual({ at });
    expect(Result.getOrThrow(decodeWire(Strings, { b64: '%%%', uri: 'a' }))).toEqual({
      b64: '%%%',
      uri: 'a',
    });
  });

  test('neither: the issues of the decode', () => {
    expect(issuesOf(decodeWire(Numbers, { n: 'five' }))).toEqual([
      { path: 'n', message: expect.stringContaining('Expected') },
    ]);
    expect(issuesOf(decodeWire(Strings, { b64: 42, uri: 'a' }))).toEqual([
      { path: 'b64', message: 'Expected string' },
    ]);
  });
});

describe('decodeGiven: a value handed over inside the process', () => {
  const Config = S.Struct({ since: S.Date, port: S.FiniteFromString });

  test('a Date stays one, a transformation gets its encoded side', () => {
    const decoded = Result.getOrThrow(decodeGiven(Config, { since: at, port: '80' }));

    expectTypeOf(decoded).toEqualTypeOf<{ readonly since: Date; readonly port: number }>();
    expect(decoded).toEqual({ since: at, port: 80 });
  });

  test('its JSON form is taken too', () => {
    expect(Result.getOrThrow(decodeGiven(Config, { since: iso, port: '80' }))).toEqual({
      since: at,
      port: 80,
    });
  });

  test('neither: the issues of the first decode', () => {
    // Its JSON form would have to be a string.
    expect(issuesOf(decodeGiven(Config, { since: 5, port: '80' }))).toEqual([
      { path: 'since', message: 'Expected a valid Date' },
    ]);
  });
});

describe('unstorableIn: where the JSON form of a schema holds something JSON cannot', () => {
  test.each<[string, S.Constraint]>([
    ['plain data', S.Struct({ a: S.String, list: S.Array(S.Number), n: S.NullOr(S.Literal(1)) })],
    [
      'what has a JSON form',
      S.Struct({
        at: S.optional(S.Date),
        o: S.Option(S.BigInt),
        map: S.ReadonlyMap(S.String, S.ReadonlySet(S.Date)),
        bytes: S.Uint8Array,
        one: S.Literal(1n),
        url: S.URL,
        json: S.Json,
      }),
    ],
    ['a class (encoded as its fields)', S.Struct({ p: Point })],
    ['unknown and any (anything may be in them)', S.Struct({ u: S.Unknown, a: S.Any })],
    [
      'Redacted (its own check: redactedIn, an error for durable events)',
      S.Struct({ r: S.Redacted(S.String) }),
    ],
    ['recursive schemas', S.Struct({ a: Plain, b: Tree, c: Counted })],
    [
      'a declaration with a JSON form of its own',
      S.instanceOf(Date, {
        toCodecJson: () => ({
          to: S.String.ast,
          transformation: SchemaTransformation.dateFromString,
        }),
      } as never),
    ],
  ])('nothing for %s', (_label, schema) => {
    expect(unstorableIn(schema)).toBeUndefined();
  });

  type Raw = { readonly children: ReadonlyArray<Raw>; readonly at: Date };
  const Raw: S.Codec<Raw> = S.Struct({ children: S.Array(S.suspend(() => Raw)), at: RawDate });

  test.each<[string, S.Constraint, { path: string; what: string }]>([
    ['a declaration', S.Struct({ at: RawDate }), { path: 'at', what: 'RawDate' }],
    [
      'one without a name',
      S.Struct({ m: S.instanceOf(Map) }),
      { path: 'm', what: 'a declared type without a name' },
    ],
    ['an optional one', S.Struct({ at: S.optional(RawDate) }), { path: 'at', what: 'RawDate' }],
    ['one in an Option', S.Struct({ o: S.Option(RawDate) }), { path: 'o.value', what: 'RawDate' }],
    ['a symbol', S.Struct({ s: S.Symbol }), { path: 's', what: 'symbol' }],
    [
      'a unique symbol',
      S.Struct({ s: S.UniqueSymbol(Symbol.for('x')) }),
      { path: 's', what: 'symbol' },
    ],
    [
      'a bigint next to text',
      S.Struct({ id: S.Union([S.String, S.BigInt]) }),
      { path: 'id', what: 'bigint' },
    ],
    [
      'a bigint literal next to text',
      S.Struct({ id: S.Union([S.String, S.Literal(1n)]) }),
      { path: 'id', what: 'bigint' },
    ],
    [
      'a checked one',
      S.Struct({ at: RawDate.check(S.makeFilter(() => true)) }),
      { path: 'at', what: 'RawDate' },
    ],
    ['a tuple element', S.Tuple([S.String, RawDate]), { path: '[1]', what: 'RawDate' }],
    ['array items', S.Struct({ list: S.Array(RawDate) }), { path: 'list[*]', what: 'RawDate' }],
    ['record values', S.Record(S.String, RawDate), { path: '[*]', what: 'RawDate' }],
    ['a union member', S.Union([S.String, RawDate]), { path: '', what: 'RawDate' }],
    // Depth first: the first place found, here inside the first child.
    ['behind a suspension', Raw, { path: 'children[*].at', what: 'RawDate' }],
    [
      'a transformation from one',
      RawDate.pipe(
        S.decodeTo(
          S.String,
          SchemaTransformation.transform({ decode: String, encode: (text) => new Date(text) }),
        ),
      ),
      { path: '', what: 'RawDate' },
    ],
  ])('finds %s', (_label, schema, found) => {
    expect(unstorableIn(schema)).toEqual(found);
  });
});

/** Any field may hold the secret on its decoded side only: `key` is sent as a text. */
const Hidden = S.String.pipe(
  S.decodeTo(
    S.Struct({ key: S.Redacted(S.String) }),
    SchemaTransformation.transform({
      decode: (key) => ({ key: Redacted.make(key) }),
      encode: ({ key }) => Redacted.value(key),
    }),
  ),
);

describe('redactedIn: where a schema holds S.Redacted', () => {
  class Login extends S.Class<Login>('Login')({ password: S.RedactedFromValue(S.String) }) {}
  type Vault = {
    readonly children: ReadonlyArray<Vault>;
    readonly key?: Redacted.Redacted<string>;
  };
  const Vault: S.Codec<Vault, unknown> = S.Struct({
    children: S.Array(S.suspend((): S.Codec<Vault, unknown> => Vault)),
    key: S.optionalKey(S.Redacted(S.String)),
  });

  test.each<[string, S.Constraint, string]>([
    ['the payload itself', S.Redacted(S.String), ''],
    ['RedactedFromValue', S.Struct({ key: S.RedactedFromValue(S.String) }), 'key'],
    [
      'a nested field',
      S.Struct({ creds: S.Struct({ password: S.Redacted(S.String) }) }),
      'creds.password',
    ],
    ['an optional field', S.Struct({ token: S.optional(S.Redacted(S.String)) }), 'token'],
    ['a union member', S.Struct({ key: S.Union([S.Null, S.Redacted(S.String)]) }), 'key'],
    ['array items', S.Struct({ keys: S.Array(S.Redacted(S.Number)) }), 'keys[*]'],
    ['a tuple element', S.Tuple([S.String, S.Redacted(S.String)]), '[1]'],
    ['record values', S.Record(S.String, S.Redacted(S.String)), '[*]'],
    [
      'a checked one',
      S.Struct({ pin: S.Redacted(S.String).check(S.makeFilter(() => true)) }),
      'pin',
    ],
    ['behind a suspension', S.Struct({ inner: S.suspend(() => S.Redacted(S.String)) }), 'inner'],
    // Depth first: the first place found, here inside the first child.
    ['a recursive schema', Vault, 'children[*].key'],
    ['a class field', S.Struct({ login: Login }), 'login.password'],
    ['a declaration parameter', S.Struct({ key: S.Option(S.Redacted(S.String)) }), 'key'],
    ['a Map value', S.ReadonlyMap(S.String, S.Redacted(S.String)), ''],
    ['the decoded side of a transformation only', Hidden, 'key'],
    ['JSON in a text', S.fromJsonString(S.Struct({ key: S.Redacted(S.String) })), 'key'],
  ])('finds %s', (_label, schema, path) => {
    expect(redactedIn(schema)).toEqual({ path });
  });

  test.each<[string, S.Constraint]>([
    ['plain data', S.Struct({ a: S.String, list: S.Array(S.Number) })],
    [
      'transformations and declarations',
      S.Struct({ at: S.DateFromString, raw: RawDate, o: S.Option(S.String) }),
    ],
    ['unknown (whatever it holds at runtime)', S.Struct({ u: S.Unknown })],
    ['a recursive schema without it', Plain],
  ])('nothing in %s', (_label, schema) => {
    expect(redactedIn(schema)).toBeUndefined();
  });
});

describe('wireCodecOf: the JSON form with Redacted values sent as "<redacted>"', () => {
  class Login extends S.Class<Login>('Login')({
    password: S.Redacted(S.String),
    n: S.NumberFromString,
  }) {}
  const secret = Redacted.make('hunter2');
  const wire = (schema: S.Constraint, value: unknown) =>
    JSON.parse(JSON.stringify(Result.getOrThrow(wireCodecOf(schema).encode(value))));

  test('a schema without Redacted has one codec', () => {
    const Measured = S.Struct({ n: S.NumberFromString });

    expect(wireCodecOf(Measured)).toBe(jsonCodecOf(Measured));
    expect(wire(Measured, { n: 2 })).toEqual({ n: '2' });
  });

  test.each<[string, S.Constraint, unknown, unknown]>([
    ['the payload itself', S.Redacted(S.String), secret, REDACTED_ON_THE_WIRE],
    [
      'next to other encoded fields',
      S.Struct({ key: S.Redacted(S.String), n: S.NumberFromString, at: S.Date }),
      { key: secret, n: 5, at },
      { key: '<redacted>', n: '5', at: iso },
    ],
    [
      'RedactedFromValue',
      S.Struct({ key: S.RedactedFromValue(S.String) }),
      { key: secret },
      { key: '<redacted>' },
    ],
    ['a Redacted number', S.Redacted(S.NumberFromString), Redacted.make(4), '<redacted>'],
    [
      'an optional field',
      S.Struct({ key: S.optional(S.Redacted(S.String)) }),
      { key: secret },
      { key: '<redacted>' },
    ],
    [
      'an optional field that is absent',
      S.Struct({ key: S.optionalKey(S.Redacted(S.String)) }),
      {},
      {},
    ],
    [
      'a default',
      S.Struct({
        key: S.Redacted(S.String).pipe(S.withDecodingDefaultType(Effect.succeed(secret))),
      }),
      { key: secret },
      { key: '<redacted>' },
    ],
    [
      'a union member',
      S.Struct({ key: S.Union([S.Number, S.Redacted(S.String)]) }),
      { key: secret },
      { key: '<redacted>' },
    ],
    ['array items', S.Array(S.Redacted(S.String)), [secret], ['<redacted>']],
    [
      'a tuple element',
      S.Tuple([S.String, S.Redacted(S.String)]),
      ['a', secret],
      ['a', '<redacted>'],
    ],
    ['record values', S.Record(S.String, S.Redacted(S.String)), { a: secret }, { a: '<redacted>' }],
    ['a checked one', S.Redacted(S.String).check(S.makeFilter(() => true)), secret, '<redacted>'],
    [
      'a class',
      S.Struct({ login: Login, n: S.NumberFromString }),
      { login: new Login({ password: secret, n: 3 }), n: 1 },
      { login: { password: '<redacted>', n: '3' }, n: '1' },
    ],
    [
      'an Option',
      S.Struct({ key: S.Option(S.Redacted(S.String)) }),
      { key: Option.some(secret) },
      { key: { _tag: 'Some', value: '<redacted>' } },
    ],
    [
      'a Map value',
      S.ReadonlyMap(S.String, S.Redacted(S.String)),
      new Map([['a', secret]]),
      [['a', '<redacted>']],
    ],
    [
      'behind a suspension',
      S.Struct({ inner: S.suspend(() => S.Redacted(S.String)) }),
      { inner: secret },
      { inner: '<redacted>' },
    ],
    [
      'a transformation with it on its decoded side only: all of the value',
      S.Struct({ hidden: Hidden, n: S.NumberFromString }),
      { hidden: { key: secret }, n: 1 },
      { hidden: '<redacted>', n: '1' },
    ],
    [
      'JSON in a text: all of the text',
      S.fromJsonString(S.Struct({ key: S.Redacted(S.String) })),
      { key: secret },
      '<redacted>',
    ],
  ])('%s', (_label, schema, value, sent) => {
    expect(wire(schema, value)).toEqual(sent);
    expect(JSON.stringify(wire(schema, value))).not.toContain('hunter2');
  });

  test('a recursive schema is derived once and encodes at every depth', () => {
    type Node = { readonly key: Redacted.Redacted<string>; readonly next: Node | null };
    const Node: S.Codec<Node, unknown> = S.Struct({
      key: S.Redacted(S.String),
      next: S.NullOr(S.suspend((): S.Codec<Node, unknown> => Node)),
    });

    expect(wire(Node, { key: secret, next: { key: secret, next: null } })).toEqual({
      key: '<redacted>',
      next: { key: '<redacted>', next: null },
    });
    expect(wireCodecOf(Node)).toBe(wireCodecOf(Node));
  });

  test('a bare S.Redacted counts as transforming: nothing takes the value for its JSON form', () => {
    expect(wireCodecOf(S.Struct({ key: S.Redacted(S.String) })).transforms).toBe(true);
    // Not a Redacted (e.g. the secret in clear): refused, and the caller sends none of it.
    const encoded = wireCodecOf(S.Struct({ key: S.Redacted(S.String) })).encode({ key: 'hunter2' });
    expect(Result.isFailure(encoded)).toBe(true);
  });

  test('only encodes: "<redacted>" never decodes back into a secret', () => {
    const { decode } = wireCodecOf(S.Struct({ key: S.Redacted(S.String) }));

    expect(Result.isFailure(decode({ key: '<redacted>' }))).toBe(true);
  });
});

describe('describedJson: what to tell a model', () => {
  type Json = Record<string, unknown>;
  const described = (schema: S.Constraint): Json => {
    const { schema: json, definitions } = S.toJsonSchemaDocument(describedJson(schema), {
      onExcessProperty: 'error',
    });
    return Object.keys(definitions).length > 0 ? { ...json, $defs: definitions } : json;
  };
  const property = (schema: S.Constraint): unknown =>
    (described(S.Struct({ v: schema })).properties as Json).v;

  test('plain data, without null, "NaN" or "Infinity"', () => {
    expect(
      described(
        S.Struct({
          n: S.Number,
          a: S.optional(S.Number),
          b: S.optionalKey(S.String),
          c: S.UndefinedOr(S.String),
          d: S.NullOr(S.String),
          e: S.optional(S.Union([S.String, S.Boolean])),
          f: S.Union([S.String, S.Boolean, S.Undefined]),
        }),
      ),
    ).toEqual({
      type: 'object',
      properties: {
        n: { type: 'number' },
        a: { type: 'number' },
        b: { type: 'string' },
        c: { type: 'string' },
        d: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        e: { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
        f: { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
      },
      required: ['n', 'd'],
      additionalProperties: false,
    });
  });

  test('a transformation and a declaration by their JSON, with what a text stands for', () => {
    expect(property(S.Date)).toEqual({
      type: 'string',
      description: 'a string that will be decoded as a Date',
    });
    expect(property(S.Date.annotate({ title: 'Due', description: 'When' }))).toEqual({
      type: 'string',
      title: 'Due',
      description: 'When',
    });
    expect(property(S.optional(S.Date).annotateKey({ description: 'Of the key' }))).toEqual({
      type: 'string',
      description: 'Of the key',
    });
    expect(property(S.fromJsonString(S.Struct({ a: S.String })))).toEqual({
      type: 'string',
      description: 'a string that will be decoded as JSON',
    });
    expect(property(S.ReadonlySet(S.Date))).toMatchObject({
      type: 'array',
      items: { type: 'string' },
    });
  });

  test('what the checks refuse is told', () => {
    const cases: Array<[S.Constraint, Json]> = [
      [S.Int, { type: 'integer' }],
      [
        S.Int.check(S.isBetween({ minimum: 1, maximum: 5 })),
        { type: 'integer', minimum: 1, maximum: 5 },
      ],
      [S.Number.check(S.isGreaterThan(0)), { type: 'number', exclusiveMinimum: 0 }],
      [S.String.check(S.isMinLength(5)), { type: 'string', minLength: 5 }],
      [S.String.check(S.isBetweenLength(2, 4)), { type: 'string', minLength: 2, maxLength: 4 }],
      [S.String.check(S.isPattern(/^[a-z]+$/)), { type: 'string', pattern: '^[a-z]+$' }],
      // Checks in a group are told like others.
      [
        S.Int.check(S.isInt32()),
        { type: 'integer', allOf: [{ minimum: -2147483648, maximum: 2147483647 }] },
      ],
      [
        S.String.check(S.makeFilterGroup([S.isPattern(/^x/), S.isMinLength(5)])),
        { type: 'string', allOf: [{ pattern: '^x' }, { minLength: 5 }] },
      ],
      // JSON Schema has no flags: the pattern would be another one.
      [S.String.check(S.isPattern(/^[a-z]+$/i)), { type: 'string' }],
      // A check of the app's own says nothing.
      [S.String.check(S.makeFilter(() => true)), { type: 'string' }],
      [S.String.check(S.makeFilter(() => true, { title: 'even' })), { type: 'string' }],
    ];
    for (const [schema, json] of cases) expect(property(schema)).toMatchObject(json);
    expect(property(S.String.check(S.isPattern(/^[a-z]+$/i)))).not.toHaveProperty('pattern');
  });

  test('what an open part is annotated with is told', () => {
    expect(property(S.Unknown.annotate({ description: 'Anything' }))).toEqual({
      description: 'Anything',
    });
    expect(property(S.Unknown)).toEqual({});
  });

  test('a union with undefined keeps what it is annotated with', () => {
    expect(property(S.UndefinedOr(S.String).annotate({ description: 'Maybe' }))).toEqual({
      type: 'string',
      description: 'Maybe',
    });
  });

  test('a recursive schema by reference', () => {
    const Folder: S.Codec<Plain> = S.Struct({
      children: S.Array(S.suspend(() => Folder)),
    }).annotate({ identifier: 'Folder' });

    expect(described(Folder)).toMatchObject({
      $ref: '#/$defs/Folder',
      $defs: { Folder: { properties: { children: { items: { $ref: '#/$defs/Folder' } } } } },
    });
  });

  test('throws for what has no JSON form, naming the place', () => {
    expect(() => describedJson(S.Struct({ at: RawDate }))).toThrow(
      'at is RawDate, which has no JSON form',
    );
    expect(() => describedJson(S.Symbol)).toThrow('The root is symbol, which has no JSON form');
  });

  test('what it allows is accepted by decodeWire', () => {
    const Input = S.Struct({
      at: S.Date,
      n: S.optional(S.Number),
      big: S.BigInt,
      tags: S.ReadonlySet(S.String),
      note: S.Option(S.String),
    });

    expect(
      Result.getOrThrow(
        decodeWire(Input, { at: iso, big: '12', tags: ['a'], note: { _tag: 'None' } }),
      ),
    ).toEqual({ at, big: 12n, tags: new Set(['a']), note: Option.none() });
  });
});

test('a derived schema leaves the original alone', () => {
  const Payload = S.Struct({ at: S.optional(S.Date) });
  const before: AST.AST = Payload.ast;

  jsonCodecOf(Payload);
  wireCodecOf(Payload);
  describedJson(Payload);

  expect(Payload.ast).toBe(before);
  expect(S.decodeUnknownSync(Payload)({ at })).toEqual({ at });
});
