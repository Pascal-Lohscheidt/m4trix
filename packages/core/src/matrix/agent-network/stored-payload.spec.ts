import { Option, Redacted, Result, Schema as S, SchemaGetter } from 'effect';
import { describe, expect, test } from 'vitest';
import * as root from '../../index.js';
import * as matrix from '../index.js';
import {
  NotJsonCompatibleError,
  storedFormOf,
  storedJsonOf,
  storedPayloadOf,
  toStoredJson,
  wirePayloadOf,
} from './stored-payload.js';

const deepFrozen = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return true;
  return Object.isFrozen(value) && Object.values(value).every(deepFrozen);
};

const notJson = (value: unknown): NotJsonCompatibleError => {
  try {
    toStoredJson(value);
  } catch (error) {
    if (error instanceof NotJsonCompatibleError) return error;
    throw error;
  }
  throw new Error('toStoredJson accepted the value');
};

describe('toStoredJson', () => {
  test('copies JSON values deeply: equal content, no shared objects, everything frozen', () => {
    const inner = { list: [1, 'two', true, null, { deep: -1.5 }], empty: {}, none: [] };
    const value = { text: 'hi ✓', inner };

    const copy = toStoredJson(value) as typeof value;

    expect(copy).toEqual(value);
    expect(copy).not.toBe(value);
    expect(copy.inner).not.toBe(inner);
    expect(copy.inner.list).not.toBe(inner.list);
    expect(deepFrozen(copy)).toBe(true);
    // The original is left as it was.
    expect(Object.isFrozen(value)).toBe(false);
    inner.list.push('later');
    expect(copy.inner.list).toHaveLength(5);
  });

  test('is what JSON.parse(JSON.stringify(value)) gives: undefined properties are left out', () => {
    const value = { a: 1, b: undefined, c: { d: undefined, e: 'x' } };

    expect(toStoredJson(value)).toEqual(JSON.parse(JSON.stringify(value)));
    expect(Object.keys(toStoredJson(value) as object)).toEqual(['a', 'c']);
  });

  test('primitives and a missing payload pass as they are', () => {
    expect(toStoredJson('text')).toBe('text');
    expect(toStoredJson(0)).toBe(0);
    expect(toStoredJson(false)).toBe(false);
    expect(toStoredJson(null)).toBe(null);
    expect(toStoredJson(undefined)).toBe(undefined);
  });

  test('keeps a __proto__ key as data, like JSON.parse', () => {
    const value = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as object;

    const copy = toStoredJson(value) as Record<string, unknown>;

    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.keys(copy)).toEqual(['__proto__', 'a']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(JSON.stringify(copy)).toBe(JSON.stringify(value));
  });

  test('objects without a prototype are plain data too', () => {
    const value = Object.assign(Object.create(null) as object, { a: 1 });

    expect(toStoredJson(value)).toEqual({ a: 1 });
  });

  test('calls toJSON as JSON.stringify does: a Date is its ISO string, a Decimal its own form', () => {
    class Decimal {
      constructor(readonly digits: string) {}
      toJSON(): string {
        return this.digits;
      }
    }
    const value = {
      at: new Date(Date.UTC(2026, 0, 2)),
      price: new Decimal('19.99'),
      list: [new Date(0)],
      nested: { invalid: new Date(Number.NaN) },
    };

    const copy = toStoredJson(value);

    expect(copy).toEqual({
      at: '2026-01-02T00:00:00.000Z',
      price: '19.99',
      list: ['1970-01-01T00:00:00.000Z'],
      nested: { invalid: null },
    });
    expect(copy).toEqual(JSON.parse(JSON.stringify(value)));
    expect(deepFrozen(copy)).toBe(true);
  });

  test('toJSON gets the key, and what it returns is copied by the same rules', () => {
    const keyed = { toJSON: (key: string) => `key "${key}"` };
    // Called once per value: what it returns is not asked for its own toJSON again.
    const wrapping = { toJSON: () => ({ at: new Date(0), again: keyed }) };
    const self = new (class Loop {
      toJSON(): this {
        return this;
      }
    })();

    expect(toStoredJson({ a: keyed, list: [keyed] })).toEqual({
      a: 'key "a"',
      list: ['key "0"'],
    });
    expect(toStoredJson(keyed)).toBe('key ""');
    expect(toStoredJson(wrapping)).toEqual({
      at: '1970-01-01T00:00:00.000Z',
      again: 'key "again"',
    });
    // One that returns the value itself: said as it is (JSON.stringify would write its fields).
    expect(notJson({ x: self }).what).toBe('a Loop whose toJSON returns itself');
    // What a toJSON returns is not asked for its own toJSON: a Decimal from one is a Decimal.
    class Decimal {
      toJSON(): string {
        return '1';
      }
    }
    expect(notJson({ x: { toJSON: () => new Decimal() } })).toMatchObject({
      path: 'x',
      what: 'a Decimal',
    });
    expect(notJson({ x: { toJSON: () => new Map() } })).toMatchObject({ path: 'x', what: 'a Map' });
    expect(notJson({ x: { toJSON: () => [undefined] } }).path).toBe('x[0]');
    // One that returns undefined: left out of an object (as JSON does), refused in an array.
    expect(toStoredJson({ a: { toJSON: () => undefined }, b: 1 })).toEqual({ b: 1 });
    expect(notJson({ list: [{ toJSON: () => undefined }] }).path).toBe('list[0]');
  });

  test('a value it produced is returned as it is: frozen, so sharing it is safe', () => {
    const copy = toStoredJson({ state: [1, 2] });

    expect(toStoredJson(copy)).toBe(copy);
    const wrapped = toStoredJson({ fold: 'log', state: copy }) as { state: unknown };
    expect(wrapped.state).toBe(copy);
  });

  test.each<[string, unknown, string, string]>([
    ['a Map', { m: new Map() }, 'm', 'a Map'],
    ['a Set', { s: new Set() }, 's', 'a Set'],
    ['an Error', { error: new Error('failed') }, 'error', 'an Error'],
    ['a class instance', { x: new (class Point {})() }, 'x', 'a Point'],
    ['an object made without a constructor name', { x: new (class {})() }, 'x', 'an object'],
    ['a bigint', { n: [1n] }, 'n[0]', 'a bigint'],
    ['NaN', { n: Number.NaN }, 'n', 'NaN'],
    ['Infinity', { list: [{ n: Number.POSITIVE_INFINITY }] }, 'list[0].n', 'Infinity'],
    ['a function', { f: () => 1 }, 'f', 'a function'],
    ['a symbol', { s: Symbol('s') }, 's', 'a symbol'],
    ['undefined in an array', { list: [1, undefined] }, 'list[1]', 'undefined'],
    ['an array hole', { list: Object.assign([1], { 2: 3 }) }, 'list[1]', 'undefined'],
    ['the root itself', new Set([1]), '', 'a Set'],
  ])('rejects %s with its path', (_label, value, path, what) => {
    const error = notJson(value);

    expect(error).toBeInstanceOf(NotJsonCompatibleError);
    expect(error.path).toBe(path);
    expect(error.what).toBe(what);
    expect(error.message).toBe(
      `${path === '' ? 'the value' : `the value at ${path}`} is not JSON-compatible: ${what}`,
    );
  });

  test('rejects a cycle, but copies a shared (acyclic) object twice', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = { back: cyclic };
    const shared = { x: 1 };

    expect(notJson(cyclic).path).toBe('self.back');
    expect(notJson(cyclic).what).toBe('a circular reference');
    const copy = toStoredJson({ one: shared, two: shared }) as { one: unknown; two: unknown };
    expect(copy).toEqual({ one: { x: 1 }, two: { x: 1 } });
  });
});

describe('storedJsonOf', () => {
  test('is toStoredJson as a Result: the copy, or the NotJsonCompatibleError', () => {
    const copied = storedJsonOf({ a: [1] });
    const refused = storedJsonOf({ at: new Map() });

    expect(Result.getOrThrow(copied)).toEqual({ a: [1] });
    expect(Object.isFrozen(Result.getOrThrow(copied))).toBe(true);
    expect(Result.isFailure(refused) && refused.failure).toBeInstanceOf(NotJsonCompatibleError);
  });

  test('a getter or a toJSON that throws is refused as such, at its path; the error is the cause', () => {
    const failure = new RangeError('failed');
    const getter = storedJsonOf({
      deep: {
        get broken(): never {
          throw failure;
        },
      },
    });
    const toJSON = storedJsonOf({
      at: new (class Stamp {
        toJSON(): never {
          throw failure;
        }
      })(),
    });

    expect(Result.isFailure(getter) && getter.failure).toMatchObject({
      path: 'deep.broken',
      what: 'a getter that threw',
      cause: failure,
    });
    expect(Result.isFailure(toJSON) && toJSON.failure).toMatchObject({
      path: 'at',
      what: 'a Stamp whose toJSON threw',
      cause: failure,
    });
  });

  test('anything else thrown while copying (a Proxy whose traps throw) is not caught', () => {
    const exotic = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new RangeError('trap failed');
        },
      },
    );

    expect(() => storedJsonOf({ exotic })).toThrow(RangeError);
  });
});

describe('storedFormOf: the stored form of an encoded payload, checked to decode again', () => {
  const at = new Date(Date.UTC(2026, 0, 2));
  const iso = '2026-01-02T00:00:00.000Z';
  /** A `Date` without a JSON form, unlike `S.Date`. */
  const RawDate = S.instanceOf(Date);
  const stored = (schema: S.Constraint, encoded: unknown) =>
    Result.getOrThrow(storedFormOf(schema, encoded));
  const refused = (schema: S.Constraint, encoded: unknown) => {
    const result = storedFormOf(schema, encoded);
    if (Result.isSuccess(result)) throw new Error('storedFormOf accepted the payload');
    return result.failure;
  };

  test('a Date in an S.Unknown field (or a record of them) is stored as its ISO string', () => {
    const ToolUsed = S.Struct({ output: S.optional(S.Unknown) });
    const Row = S.Record(S.String, S.Unknown);

    expect(stored(ToolUsed, { output: [{ id: 1, createdAt: at }] })).toEqual({
      output: [{ id: 1, createdAt: iso }],
    });
    expect(stored(Row, { createdAt: at, n: 1 })).toEqual({ createdAt: iso, n: 1 });
    expect(stored(S.Unknown, at)).toBe(iso);
  });

  test('a stored form its schema does not decode is refused, naming the value toJSON changed', () => {
    // RawDate: the ISO string toJSON gives is no Date.
    const error = refused(S.Struct({ ok: S.Unknown, at: RawDate }), { ok: at, at });

    expect(error).toBeInstanceOf(NotJsonCompatibleError);
    expect(error).toMatchObject({ path: 'at', what: 'a Date' });
    // Deeper: what toJSON returned is not what the schema expects there.
    class Money {
      toJSON() {
        return { cents: '100' };
      }
    }
    const Priced = S.Struct({ price: S.instanceOf(Money) });
    expect(refused(Priced, { price: new Money() })).toMatchObject({
      path: 'price',
      what: 'a Money',
    });
    // An Option or a Result where the schema has no codec for one: its toJSON form is none.
    const RawOption = S.declare(Option.isOption);
    const RawResult = S.declare(Result.isResult);
    expect(refused(S.Struct({ o: RawOption }), { o: Option.some(1) })).toMatchObject({
      path: 'o',
      what: 'an Option',
    });
    expect(refused(S.Struct({ e: RawResult }), { e: Result.succeed(1) })).toMatchObject({
      path: 'e',
      what: 'a Result',
    });
    // A decode issue inside the value toJSON changed (here its `cents`) is about that value too.
    class Price {
      readonly cents = 100;
      toJSON() {
        return { cents: '100' };
      }
    }
    expect(
      refused(S.Struct({ price: S.Struct({ cents: S.Number }) }), { price: new Price() }),
    ).toMatchObject({ path: 'price', what: 'a Price' });
    // In an array: the item's index is in the path.
    expect(refused(S.Struct({ list: S.Array(RawDate) }), { list: [at] })).toMatchObject({
      path: 'list[0]',
      what: 'a Date',
    });
    // A check over the whole payload: the issue is at the root, above the Date.
    const Dated = S.Struct({ at: S.Unknown }).check(
      S.makeFilter((value) => value.at instanceof Date),
    );
    expect(refused(Dated, { at })).toMatchObject({ path: 'at', what: 'a Date' });
  });

  test('an undefined property is left out, not written as null', () => {
    expect(stored(S.Struct({ note: S.UndefinedOr(S.String) }), { note: undefined })).toEqual({});
    expect(stored(S.Struct({ note: S.optional(S.String) }), { note: undefined })).toEqual({});
  });

  test('a decode issue no toJSON caused is not its concern: the payload is stored', () => {
    // Never decodes, whatever is stored: as without a Date, folds skip (and report) it.
    const Broken = S.String.pipe(
      S.decodeTo(S.String, {
        decode: SchemaGetter.forbidden(() => 'never'),
        encode: SchemaGetter.passthrough(),
      }),
    );

    expect(stored(S.Struct({ at: S.Unknown, broken: Broken }), { at, broken: 'x' })).toEqual({
      at: iso,
      broken: 'x',
    });
  });

  test('with nothing changed, the copy is all there is', () => {
    const Plain = S.Struct({ text: S.String });

    expect(stored(Plain, { text: 'hi' })).toEqual({ text: 'hi' });
    expect(refused(Plain, { text: 'hi', m: new Map() })).toMatchObject({
      path: 'm',
      what: 'a Map',
    });
  });
});

describe('storedPayloadOf: a payload encoded with its schema, as frozen JSON', () => {
  const stored = (schema: S.Constraint, value: unknown) =>
    Result.getOrThrow(storedPayloadOf(schema, value));
  const refused = (schema: S.Constraint, value: unknown) => {
    const result = storedPayloadOf(schema, value);
    if (Result.isSuccess(result)) throw new Error('storedPayloadOf accepted the payload');
    return result.failure;
  };

  test('a transforming schema encodes; the copy is frozen', () => {
    const Payload = S.Struct({ n: S.NumberFromString, at: S.Date, tag: S.optional(S.String) });

    const encoded = stored(Payload, { n: 42, at: new Date('2026-01-02T03:04:05.000Z') });

    expect(encoded).toEqual({ n: '42', at: '2026-01-02T03:04:05.000Z' });
    expect(deepFrozen(encoded)).toBe(true);
  });

  test('a schema that does not transform: the JSON copy of the value itself', () => {
    const Plain = S.Struct({ text: S.String, any: S.Unknown });
    const frozen = toStoredJson({ text: 'hi', any: 1 });

    expect(stored(Plain, { text: 'hi', any: { at: new Date(0), gone: undefined } })).toEqual({
      text: 'hi',
      any: { at: '1970-01-01T00:00:00.000Z' },
    });
    // Frozen JSON already: no second copy.
    expect(stored(Plain, frozen)).toBe(frozen);
  });

  test('NaN and Infinity have a JSON form as text; next to text in a union they have none', () => {
    const Measured = S.Struct({ n: S.Number, list: S.Array(S.Number) });

    expect(stored(Measured, { n: Number.NaN, list: [1, Number.NEGATIVE_INFINITY] })).toEqual({
      n: 'NaN',
      list: [1, '-Infinity'],
    });
    expect(
      refused(S.Struct({ n: S.Union([S.String, S.Number]) }), { n: Number.NaN }),
    ).toMatchObject({ _tag: 'NotJsonCompatibleError', path: 'n', what: 'NaN' });
    expect(refused(S.Struct({ n: S.Unknown }), { n: Number.NaN })).toMatchObject({
      _tag: 'NotJsonCompatibleError',
      path: 'n',
      what: 'NaN',
    });
  });

  test('a value the schema cannot encode fails with its SchemaError', () => {
    const Payload = S.Struct({ n: S.NumberFromString, at: S.Date });

    expect(refused(Payload, { n: 'already a string', at: 'not a Date' })._tag).toBe('SchemaError');
  });

  test('what JSON cannot hold is named with its path, never its value', () => {
    const cases: Array<[S.Constraint, unknown, string, string]> = [
      [S.Struct({ at: S.instanceOf(Date) }), { at: new Date(0) }, 'at', 'a Date'],
      [S.Struct({ s: S.Symbol }), { s: Symbol('secret') }, 's', 'a symbol'],
      [S.Struct({ any: S.Unknown }), { any: { big: 1n } }, 'any.big', 'a bigint'],
      // Also next to parts that do need the codec.
      [
        S.Struct({ at: S.Date, any: S.Array(S.Any) }),
        { at: new Date(0), any: [new Map()] },
        'any[0]',
        'a Map',
      ],
    ];
    for (const [schema, value, path, what] of cases) {
      const error = refused(schema, value);
      expect(error).toBeInstanceOf(NotJsonCompatibleError);
      expect(error).toMatchObject({ path, what });
      expect(error.message).not.toContain('secret');
    }
  });

  test('a Redacted value is never written: the store must not hold the secret', () => {
    const error = refused(S.Struct({ key: S.Redacted(S.String) }), {
      key: Redacted.make('hunter2'),
    });

    expect(error._tag).toBe('SchemaError');
    expect(error.message).not.toContain('hunter2');
  });
});

describe('wirePayloadOf: what is streamed of a payload that is not stored', () => {
  const secret = Redacted.make('hunter2');

  test('its JSON form', () => {
    expect(
      wirePayloadOf(S.Struct({ n: S.NumberFromString, at: S.Date }), { n: 2, at: new Date(0) }),
    ).toEqual({ n: '2', at: '1970-01-01T00:00:00.000Z' });
  });

  test('a payload without a JSON form is sent as it is, when it holds no secret', () => {
    const value = { at: new Map() };

    expect(wirePayloadOf(S.Struct({ at: S.instanceOf(Map) }), value)).toBe(value);
    expect(wirePayloadOf(S.Struct({ n: S.NumberFromString }), 'other')).toBe('other');
  });

  test('a Redacted value is "<redacted>", the rest of the payload encoded', () => {
    expect(
      wirePayloadOf(S.Struct({ key: S.Redacted(S.String), n: S.NumberFromString }), {
        key: secret,
        n: 1,
      }),
    ).toEqual({ key: '<redacted>', n: '1' });
  });

  test('fails closed: a payload its schema cannot encode may be the secret itself, in clear', () => {
    const Keyed = S.Struct({ key: S.Redacted(S.String) });
    const Both = S.Struct({ key: S.Redacted(S.String), any: S.Unknown });

    expect(wirePayloadOf(Keyed, { key: 'hunter2' })).toBe('<redacted>');
    expect(wirePayloadOf(Keyed, 'hunter2')).toBe('<redacted>');
    expect(wirePayloadOf(Both, { key: secret, any: new Map([['a', 'hunter2']]) })).toBe(
      '<redacted>',
    );
  });
});

describe('exports', () => {
  test('the stored-payload helpers and wireEnvelope are internal', () => {
    for (const entry of [root, matrix]) {
      for (const internal of [
        'toStoredJson',
        'storedJsonOf',
        'storedFormOf',
        'storedPayloadOf',
        'NotJsonCompatibleError',
        'jsonCodecOf',
        'wireCodecOf',
        'decodeJson',
        'decodeWire',
        'decodeGiven',
        'describedJson',
        'unstorableIn',
        'redactedIn',
        'wirePayloadOf',
        'schemaText',
        'isMadeEvent',
        'preparePublish',
        'wireEnvelope',
        'fromWireEnvelope',
      ]) {
        expect(entry).not.toHaveProperty(internal);
      }
    }
  });
});
