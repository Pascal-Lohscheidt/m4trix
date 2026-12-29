/**
 * The JSON of `@m4trix/core` as 0.18 wrote and accepted it on Effect 3: stored events, SSE frames,
 * request bodies, tool schemas and calls, compaction checkpoints. The `*.json` files beside this
 * spec were recorded by running that version; conversations and clients out there hold the same
 * bytes, so what this version writes and reads is compared with them. Every line that differs is
 * listed in `differences.json`, by its reason.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BigDecimal,
  Chunk,
  DateTime,
  Duration,
  Effect,
  HashMap,
  Option,
  Redacted,
  Result,
  Schema as S,
  SchemaTransformation,
} from 'effect';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type {
  AgentNetworkStore,
  StoredEvent,
} from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { ContextFold } from '../context/context-fold.js';
import { isFoldCheckpointEvent } from '../context/fold-checkpoint.js';
import { SegmentedFold } from '../context/segmented-fold.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { Tool } from '../tool.js';
import { toAiSdkTools, toAnthropicTools, toOpenAITools } from '../tool-formatters.js';

/* ─── Recorded files ─── */

const here = dirname(fileURLToPath(import.meta.url));

const jsonFile = <T>(file: string): T => JSON.parse(readFileSync(join(here, file), 'utf8'));

/**
 * Every line that differs from the recordings on Effect 4, by the reason it may: what is at each
 * path now, `"(nothing)"` when nothing is. The recordings themselves are never touched.
 */
type Differences = ReadonlyArray<{
  readonly reason: string;
  readonly now: Record<string, Record<string, Record<string, unknown>>>;
}>;
const NOTHING = '(nothing)';

/** `value` with `now` at `path` (`.a.b[0]`, a field with other characters as `["b.c"]`). */
function withAt(value: unknown, path: string, now: unknown): unknown {
  const keys = [...path.matchAll(/\.([\w$]+)|\[(\d+)\]|\[("[^"]+")\]/g)].map(
    ([, field, index, quoted]) => field ?? index ?? JSON.parse(quoted as string),
  );
  const result = structuredClone(value);
  const last = keys.pop() as string;
  const parent = keys.reduce((at, key) => at[key], result as Record<string, never>);
  expect(now, `${path} differs`).not.toEqual(last in parent ? parent[last] : NOTHING);
  if (now === NOTHING) delete parent[last];
  else parent[last] = now as never;
  return result;
}

/**
 * The recording `file`, with this version's differences. A difference at `.parameters` (of a tool)
 * is one at each of `parameters`.
 */
function recording(file: string, parameters: readonly string[] = []) {
  const recorded = jsonFile<Record<string, unknown>>(file);
  const differences = jsonFile<Differences>('differences.json').map(({ now }) => now[file] ?? {});
  const checked = new Set<string>();
  afterAll(() => {
    // Nothing recorded is left out, no difference is about a case that is gone.
    const named = [recorded, ...differences].flatMap(Object.keys);
    expect(named.filter((name) => !checked.has(name))).toEqual([]);
  });
  return {
    check(name: string, actual: unknown) {
      checked.add(name);
      const expected = differences
        .flatMap((cases) => Object.entries(cases[name] ?? {}))
        .flatMap(([path, now]) =>
          path.startsWith('.parameters')
            ? parameters.map((at) => [path.replace('.parameters', at), now] as const)
            : [[path, now] as const],
        )
        .reduce((value, [path, now]) => withAt(value, path, now), recorded[name]);
      const now = JSON.parse(JSON.stringify(actual));
      expect(now).toEqual(expected);
    },
    get: (name: string): unknown => recorded[name],
  };
}

/* ─── A decoded value as JSON ─── */

/** `value` as JSON that tells apart what JSON would not: dates, options, classes, undefined. */
function shown(value: unknown): unknown {
  if (value === undefined) return { $undefined: true };
  if (typeof value === 'bigint') return { $bigint: String(value) };
  if (typeof value === 'number' && !Number.isFinite(value)) return { $number: String(value) };
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(shown);
  if (value instanceof Date) return { $date: String(value.toJSON()) };
  if (value instanceof URL) return { $url: value.href };
  if (value instanceof Uint8Array) return { $bytes: [...value] };
  if (value instanceof Map) return { $map: [...value].map(([k, v]) => [shown(k), shown(v)]) };
  if (value instanceof Set) return { $set: [...value].map(shown) };
  if (Option.isOption(value)) return { $option: Option.toArray(value).map(shown) };
  if (Result.isResult(value)) {
    return Result.isSuccess(value)
      ? { $ok: shown(value.success) }
      : { $failed: shown(value.failure) };
  }
  if (Redacted.isRedacted(value)) return { $redacted: shown(Redacted.value(value)) };
  if (Duration.isDuration(value)) return { $duration: Duration.format(value) };
  if (DateTime.isDateTime(value)) return { $dateTime: DateTime.formatIso(value) };
  if (BigDecimal.isBigDecimal(value)) return { $bigDecimal: BigDecimal.format(value) };
  if (Chunk.isChunk(value)) return { $chunk: Chunk.toReadonlyArray(value).map(shown) };
  if (HashMap.isHashMap(value)) return { $hashMap: HashMap.toEntries(value).map(shown) };
  const fields = Object.fromEntries(Object.keys(value).map((k) => [k, shown(value[k as never])]));
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? fields
    : { $class: value.constructor.name, ...fields };
}

/* ─── The catalogue ─── */

class Money extends S.Class<Money>('Money')({ cents: S.NumberFromString, currency: S.String }) {}
class Receipt extends S.TaggedClass<Receipt>()('Receipt', {
  total: Money,
  paidAt: S.optional(S.Date),
}) {}

type Topic = { readonly name: string; readonly since: Date; readonly parts: readonly Topic[] };
const Topic: S.Codec<Topic> = S.Struct({
  name: S.String,
  since: S.Date,
  parts: S.Array(S.suspend(() => Topic)),
});
type Tree = { readonly name: string; readonly parts?: readonly Tree[] | undefined };
const Tree: S.Codec<Tree> = S.Struct({
  name: S.String,
  parts: S.optional(S.Array(S.suspend(() => Tree))),
});
enum Size {
  Small = 'small',
  Large = 'large',
}
/** Effect 3 had `S.BooleanFromString`. */
const BooleanFromString = S.Literals(['true', 'false']).pipe(
  S.decodeTo(
    S.Boolean,
    SchemaTransformation.transform({
      decode: (text) => text === 'true',
      encode: (flag) => (flag ? 'true' : 'false'),
    }),
  ),
);
const Part = S.Union([
  S.TaggedStruct('text', { text: S.String }),
  S.TaggedStruct('image', { url: S.String, takenAt: S.optional(S.Date) }),
  S.TaggedStruct('call', { id: S.String, args: S.Unknown }),
]);

const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
const AT = at.toISOString();
/** Has a `toJSON`, as `Decimal`, `Temporal` or AI SDK values do. */
const price = { amount: 12, toJSON: (): unknown => ({ amount: '12.00', tax: undefined }) };

type PayloadCase = {
  readonly schema: S.Constraint;
  /** What an agent emits: the stored event, the SSE frame, and what reading it back gives. */
  readonly emits?: Record<string, unknown>;
  /** What a client sends as the body of a start request: what the agent sees, or the response. */
  readonly bodies?: Record<string, unknown>;
  readonly transient?: true;
};

const payloads: Record<string, PayloadCase> = {
  'plain struct': {
    schema: S.Struct({
      text: S.String,
      n: S.Number,
      flag: S.Boolean,
      nothing: S.Null,
      nested: S.Struct({ list: S.Array(S.Number) }),
    }),
    emits: {
      value: { text: 'hi ✓\n"', n: -1.5, flag: true, nothing: null, nested: { list: [1, 2] } },
      'an unknown field': {
        text: '',
        n: 0,
        flag: false,
        nothing: null,
        nested: { list: [], more: 1 },
        more: 1,
      },
      'wrong types': { text: 1, n: 'x', flag: null, nested: { list: [1, 'two'] } },
      NaN: { text: '', n: Number.NaN, flag: false, nothing: null, nested: { list: [] } },
      Infinity: {
        text: '',
        n: 1,
        flag: false,
        nothing: null,
        nested: { list: [1, Number.POSITIVE_INFINITY] },
      },
    },
    bodies: {
      value: { text: 'hi', n: 1, flag: true, nothing: null, nested: { list: [1] } },
      'an unknown field': {
        text: 'hi',
        n: 1,
        flag: true,
        nothing: null,
        nested: { list: [], more: 1 },
        more: 1,
      },
      'every field wrong': { text: 1, n: 'x', flag: null, nothing: 0, nested: { list: [1, 'b'] } },
      'fields missing': { text: 'hi' },
      'not an object': 'hi',
      null: null,
      array: [],
      'NaN as a string': { text: '', n: 'NaN', flag: true, nothing: null, nested: { list: [] } },
    },
  },
  'empty struct': {
    schema: S.Struct({}),
    emits: { value: {} },
    bodies: { value: {}, 'an unknown field': { more: 1 } },
  },
  optional: {
    schema: S.Struct({ a: S.optional(S.String), b: S.Number }),
    emits: { present: { a: 'x', b: 1 }, absent: { b: 1 }, undefined: { a: undefined, b: 1 } },
    bodies: { present: { a: 'x', b: 1 }, absent: { b: 1 }, null: { a: null, b: 1 } },
  },
  'optional beside a date': {
    schema: S.Struct({ a: S.optional(S.String), at: S.Date, until: S.optional(S.Date) }),
    emits: {
      present: { a: 'x', at, until: at },
      absent: { at },
      undefined: { a: undefined, at, until: undefined },
    },
    bodies: {
      present: { a: 'x', at: AT, until: AT },
      absent: { at: AT },
      null: { a: null, at: AT, until: null },
    },
  },
  'optional, exact': {
    schema: S.Struct({ a: S.optionalKey(S.String) }),
    emits: { present: { a: 'x' }, absent: {}, undefined: { a: undefined } },
    bodies: { present: { a: 'x' }, absent: {}, null: { a: null } },
  },
  'optional with a default': {
    schema: S.Struct({ a: S.Number.pipe(S.withDecodingDefaultType(Effect.succeed(3))) }),
    emits: { present: { a: 1 }, absent: {}, undefined: { a: undefined } },
    bodies: { present: { a: 1 }, absent: {}, null: { a: null } },
  },
  'optional as an option': {
    schema: S.Struct({ a: S.OptionFromOptional(S.String) }),
    emits: { present: { a: Option.some('x') }, absent: { a: Option.none() } },
    bodies: { present: { a: 'x' }, absent: {}, null: { a: null } },
  },
  'null or': {
    schema: S.Struct({ a: S.NullOr(S.String), b: S.NullOr(S.Date) }),
    emits: { values: { a: 'x', b: at }, nulls: { a: null, b: null } },
    bodies: { values: { a: 'x', b: AT }, nulls: { a: null, b: null }, absent: {} },
  },
  'undefined or': {
    schema: S.Struct({ a: S.UndefinedOr(S.String), b: S.NullishOr(S.Date) }),
    emits: {
      values: { a: 'x', b: at },
      undefined: { a: undefined, b: undefined },
      null: { a: undefined, b: null },
    },
    bodies: { values: { a: 'x', b: AT }, absent: {}, nulls: { a: null, b: null } },
  },
  'literal union': {
    schema: S.Struct({ v: S.NullOr(S.Literals(['a', 'b', 1, true])) }),
    emits: { string: { v: 'b' }, number: { v: 1 }, true: { v: true }, null: { v: null } },
    bodies: { string: { v: 'b' }, 'not one': { v: 'c' }, absent: {} },
  },
  enum: {
    schema: S.Struct({ size: S.Enum(Size) }),
    emits: { value: { size: Size.Large } },
    bodies: { value: { size: 'small' }, 'not one': { size: 'medium' } },
  },
  'tagged union': {
    schema: S.Struct({ parts: S.Array(Part) }),
    emits: {
      value: {
        parts: [
          { _tag: 'text', text: 'hi' },
          { _tag: 'image', url: 'u', takenAt: at },
          { _tag: 'image', url: 'u', takenAt: undefined },
          { _tag: 'call', id: '1', args: { at, none: undefined, deep: [{ price }] } },
        ],
      },
    },
    bodies: {
      value: { parts: [{ _tag: 'image', url: 'u', takenAt: AT }] },
      'unknown tag': { parts: [{ _tag: 'video', url: 'u' }] },
      'wrong field': { parts: [{ _tag: 'text', text: 1 }] },
    },
  },
  record: {
    schema: S.Struct({
      counts: S.Record(S.String, S.Number),
      dates: S.Record(S.String, S.Date),
      open: S.Record(S.String, S.Unknown),
    }),
    emits: {
      value: {
        counts: { a: 1, 'b.c': 2 },
        dates: { x: at },
        open: { at, none: undefined, list: [1, { deep: null }] },
      },
      empty: { counts: {}, dates: {}, open: {} },
    },
    bodies: {
      value: { counts: { a: 1 }, dates: { x: AT }, open: { y: [null] } },
      'wrong value': { counts: { a: 'b' }, dates: { x: 'soon' }, open: {} },
    },
  },
  'array and tuple': {
    schema: S.Struct({
      list: S.Array(S.Struct({ a: S.optional(S.Number) })),
      pair: S.Tuple([S.String, S.Date]),
      some: S.NonEmptyArray(S.String),
      rest: S.TupleWithRest(S.Tuple([S.String]), [S.Number]),
      last: S.Tuple([S.String, S.optionalKey(S.Number)]),
    }),
    emits: {
      value: {
        list: [{ a: 1 }, {}, { a: undefined }],
        pair: ['x', at],
        some: ['one'],
        rest: ['x', 1, 2],
        last: ['x'],
      },
    },
    bodies: {
      value: { list: [{ a: 1 }, {}], pair: ['x', AT], some: ['a'], rest: ['x'], last: ['x', 1] },
      wrong: { list: [1], pair: ['x'], some: [], rest: [], last: ['x', 1, 2] },
    },
  },
  date: {
    schema: S.Struct({ at: S.Date }),
    emits: { value: { at }, 'an ISO string': { at: AT }, invalid: { at: new Date('nope') } },
    bodies: { value: { at: AT }, 'a day': { at: '2026-01-02' }, wrong: { at: 'soon' } },
  },
  'number from string': {
    schema: S.Struct({ n: S.NumberFromString }),
    emits: { value: { n: 2 }, 'a string': { n: '2' } },
    bodies: { value: { n: '2.50' }, 'a number': { n: 2 }, wrong: { n: 'two' } },
  },
  option: {
    schema: S.Struct({ note: S.Option(S.String), at: S.Option(S.Date) }),
    emits: {
      some: { note: Option.some('x'), at: Option.some(at) },
      none: { note: Option.none(), at: Option.none() },
    },
    bodies: {
      some: { note: { _tag: 'Some', value: 'x' }, at: { _tag: 'Some', value: AT } },
      none: { note: { _tag: 'None' }, at: { _tag: 'None' } },
      wrong: { note: 'x', at: null },
    },
  },
  class: {
    schema: S.Struct({ money: Money, receipt: S.optional(Receipt) }),
    emits: {
      value: {
        money: new Money({ cents: 5, currency: 'EUR' }),
        receipt: new Receipt({ total: new Money({ cents: 6, currency: 'USD' }), paidAt: at }),
      },
      'an absent field': {
        money: new Money({ cents: 5, currency: 'EUR' }),
        receipt: new Receipt({ total: new Money({ cents: 6, currency: 'USD' }) }),
      },
      'the encoded form': { money: { cents: '5', currency: 'EUR' } },
    },
    bodies: {
      value: {
        money: { cents: '5', currency: 'EUR' },
        receipt: { _tag: 'Receipt', total: { cents: '6', currency: 'USD' }, paidAt: AT },
      },
      wrong: { money: { cents: 'x' } },
    },
  },
  'class as payload': {
    schema: Money,
    emits: { value: new Money({ cents: 5, currency: 'EUR' }) },
    bodies: { value: { cents: '5', currency: 'EUR' } },
  },
  recursive: {
    schema: S.Struct({ topic: Topic, tree: Tree }),
    emits: {
      value: {
        topic: { name: 'a', since: at, parts: [{ name: 'b', since: at, parts: [] }] },
        tree: { name: 'a', parts: [{ name: 'b' }, { name: 'c', parts: undefined }] },
      },
    },
    bodies: {
      value: {
        topic: { name: 'a', since: AT, parts: [{ name: 'b', since: AT, parts: [] }] },
        tree: { name: 'a', parts: [{ name: 'b' }] },
      },
      wrong: {
        topic: { name: 'a', since: AT, parts: [{ name: 'b', since: 1, parts: [] }] },
        tree: { name: 'a', parts: [{ parts: [] }] },
      },
    },
  },
  unknown: {
    schema: S.Struct({ v: S.Unknown }),
    emits: {
      date: { v: at },
      'undefined field': { v: { a: undefined, b: { c: undefined, d: 1 } } },
      nested: { v: { list: [1, 'two', null, { deep: [true] }], empty: {} } },
      toJSON: { v: { price, list: [price] } },
      undefined: { v: undefined },
      null: { v: null },
      error: { v: new Error('boom') },
      map: { v: new Map([['a', 1]]) },
      bigint: { v: { n: 1n } },
      'undefined in an array': { v: [1, undefined] },
      NaN: { v: { n: Number.NaN } },
      function: { v: { f: () => 1 } },
      symbol: { v: Symbol('s') },
    },
    bodies: { nested: { v: { list: [1, null] } }, absent: {} },
  },
  'unknown beside a date': {
    schema: S.Struct({
      at: S.Date,
      output: S.Unknown,
      any: S.optional(S.Any),
      steps: S.Array(S.Struct({ n: S.NumberFromString, result: S.optional(S.Unknown) })),
    }),
    emits: {
      value: {
        at,
        output: { at, a: undefined, price, list: [{ at }] },
        any: [at, { a: undefined }],
        steps: [{ n: 1, result: { at, a: undefined } }, { n: 2, result: undefined }, { n: 3 }],
      },
      'not JSON': { at, output: null, steps: [{ n: 1, result: { cause: new Error('boom') } }] },
    },
    bodies: { value: { at: AT, output: { at: AT }, steps: [{ n: '1', result: [null] }] } },
  },
  object: {
    schema: S.Struct({ o: S.ObjectKeyword }),
    emits: { value: { o: { at, a: undefined } } },
    bodies: { value: { o: { a: 1 } }, wrong: { o: 'x' } },
  },
  filters: {
    schema: S.Struct({
      n: S.Int.check(S.isBetween({ minimum: 1, maximum: 10 })),
      text: S.String.check(S.isMinLength(2), S.isMaxLength(4), S.isPattern(/^[a-z]+$/)),
      id: S.String.check(S.isUUID()),
      name: S.NonEmptyString.pipe(S.brand('Name')),
      even: S.Number.check(S.makeFilter((n) => n % 2 === 0 || 'must be even')),
    }),
    emits: {
      value: {
        n: 3,
        text: 'abc',
        id: '7e57d004-2b97-4e7a-b45f-5387367791cd',
        name: 'x',
        even: 2,
      },
    },
    bodies: {
      wrong: { n: 11, text: 'A', id: 'x', name: '', even: 3 },
      'more wrong': { n: 1.5, text: 'abcde', id: 1, name: 'x', even: '2' },
    },
  },
  strings: {
    schema: S.Struct({ trimmed: S.Trim, base64: S.StringFromBase64, flag: BooleanFromString }),
    emits: { value: { trimmed: 'x', base64: 'hi', flag: true } },
    bodies: {
      value: { trimmed: ' x ', base64: 'aGk=', flag: 'false' },
      wrong: { trimmed: 1, base64: '?', flag: 'maybe' },
    },
  },
  'JSON in a string': {
    schema: S.Struct({ data: S.fromJsonString(S.Struct({ at: S.Date })) }),
    emits: { value: { data: { at } } },
    bodies: { value: { data: `{"at":"${AT}"}` }, wrong: { data: '{' } },
  },
  bigint: {
    schema: S.Struct({ big: S.BigInt }),
    emits: { value: { big: 12345678901234567890n } },
    bodies: { value: { big: '12' }, wrong: { big: 'x' } },
  },
  'map and set': {
    schema: S.Struct({
      map: S.ReadonlyMap(S.String, S.Date),
      set: S.ReadonlySet(S.Number),
      hash: S.HashMap(S.String, S.Number),
      chunk: S.Chunk(S.Number),
    }),
    emits: {
      value: {
        map: new Map([['a', at]]),
        set: new Set([1, 2]),
        hash: HashMap.make(['a', 1]),
        chunk: Chunk.make(1, 2),
      },
    },
    bodies: { value: { map: [['a', AT]], set: [1], hash: [['a', 1]], chunk: [1] } },
  },
  'bytes, urls, durations': {
    schema: S.Struct({
      bytes: S.Uint8Array,
      base64: S.Uint8ArrayFromBase64,
      url: S.URL,
      duration: S.Duration,
      millis: S.DurationFromMillis,
      utc: S.DateTimeUtc,
      decimal: S.BigDecimal,
    }),
    emits: {
      value: {
        bytes: new Uint8Array([1, 2, 255]),
        base64: new Uint8Array([1, 2, 255]),
        url: new URL('https://example.com/a?b=c'),
        duration: Duration.seconds(90),
        millis: Duration.seconds(90),
        utc: DateTime.makeUnsafe(at),
        decimal: BigDecimal.fromStringUnsafe('1.50'),
      },
    },
  },
  either: {
    schema: S.Struct({ v: S.Result(S.Date, S.String) }),
    emits: { right: { v: Result.succeed(at) }, left: { v: Result.fail('no') } },
  },
  'typed instances': {
    schema: S.Struct({ v: S.Union([S.Date, S.BigInt]) }),
    emits: { date: { v: at }, bigint: { v: 1n } },
  },
  'map instance': {
    schema: S.Struct({ v: S.ReadonlyMap(S.String, S.Number) }),
    emits: { value: { v: new Map([['a', 1]]) } },
  },
  symbol: {
    schema: S.Struct({ v: S.Symbol }),
    emits: { value: { v: Symbol.for('s') } },
  },
  instance: {
    schema: S.Struct({ v: S.instanceOf(Error) }),
    emits: { value: { v: new Error('boom') } },
  },
  'redacted, transient': {
    schema: S.Struct({
      token: S.Redacted(S.String.check(S.isMinLength(12))),
      maybe: S.optional(S.Redacted(S.String)),
      at: S.Date,
    }),
    transient: true,
    emits: {
      value: { token: Redacted.make('hunter2hunter2'), at },
      both: { token: Redacted.make('hunter2hunter2'), maybe: Redacted.make('hunter3'), at },
      'too short': { token: Redacted.make('hunter2'), at },
    },
    bodies: {
      value: { token: 'hunter2hunter2', at: AT },
      'too short': { token: 'hunter2', at: AT },
      'wrong type': { token: { secret: 'hunter2' }, at: AT },
      'another field': { token: 'hunter2hunter2', at: 'soon' },
    },
  },
};

/* ─── Running it ─── */

const Start = AgentNetworkEvent.of('start', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({}));
const quiet = { warn: vi.fn(), error: vi.fn() };
const ids = { requestToContextId: () => 'ctx', requestToRunId: () => 'run-1' };
const key = { namespace: 'anonymous', contextId: 'ctx' };

const post = (body: unknown): Request =>
  new Request('http://test/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

/**
 * `text` with the random ids numbered in order of appearance, and the time and cursors fixed;
 * without `meta.agentId`, who emitted the event: 0.18 did not say (see `emitted`).
 */
function normalized(text: string): string {
  const uuids = new Map<string, string>();
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, (uuid) => {
      if (uuid === '7e57d004-2b97-4e7a-b45f-5387367791cd') return uuid;
      if (!uuids.has(uuid)) uuids.set(uuid, `uuid-${uuids.size + 1}`);
      return uuids.get(uuid) as string;
    })
    .replace(/"ts":\d+/g, '"ts":0')
    .replace(/"agentId":"[^"]+",/g, '')
    .replace(/"(through|cursor)":"[^"]+"/g, '"$1":"cursor"')
    .replace(/^id: .*$/gm, 'id: cursor');
}

const normalizedJson = (value: unknown): unknown => JSON.parse(normalized(JSON.stringify(value)));

const frameOf = (text: string, name: string): string | undefined =>
  text
    .split('\n\n')
    .find((frame) => frame.split('\n').includes(`event: ${name}`))
    ?.replace(/$/, '\n\n');

const storedNamed = async (store: AgentNetworkStore, name: string): Promise<StoredEvent[]> =>
  (await store.readContext(key)).events.filter((event) => event.name === name);

/** What the fold of `subject` events with `schema` reads from `stored`, on a fresh network. */
async function readBack(schema: S.Constraint, stored: StoredEvent): Promise<unknown> {
  const Subject = AgentNetworkEvent.of('subject', schema);
  const Seen = ContextFold.of('seen')
    .initial((): readonly unknown[] => [])
    .on(Subject, (state, { payload }) => [...state, payload]);
  const store = createInMemoryNetworkStore();
  await store.append(key, stored);
  let read: readonly unknown[] = [];
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('reader')
          .listensTo([Start])
          .emits([Done])
          .folds([Seen])
          .logic(async ({ folds, emit }) => {
            read = await folds.seen();
            emit(Done.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Done);
    },
    { store, logger: quiet },
  );
  const api = network.expose(registerSSEStream({ triggerEvents: [Start] }));
  const next = FetchEndpoint.from(api, { ...ids, requestToRunId: () => 'run-2' });
  await (await next.handler()(post({}))).text();
  return read.length === 1 ? shown(read[0]) : { $notRead: read.length };
}

/** An agent emits `value` as a `subject` event: what is stored, streamed, or thrown at it. */
async function emitted({ schema, transient }: PayloadCase, value: unknown) {
  const Subject = AgentNetworkEvent.of('subject', schema, { transient });
  const store = createInMemoryNetworkStore();
  let error: string | undefined;
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('writer')
          .listensTo([Start])
          .emits([Subject, Done])
          .logic(async ({ emit }) => {
            try {
              emit({ name: 'subject', payload: value });
            } catch (thrown) {
              error = (thrown as Error).message;
            }
            emit(Done.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Done);
    },
    { store, logger: quiet },
  );
  const api = network.expose(registerSSEStream({ triggerEvents: [Start] }));
  const text = await (await FetchEndpoint.from(api, ids).handler()(post({}))).text();
  if (error !== undefined) return { error };
  const frame = normalized(frameOf(text, 'subject') ?? 'none');
  const [event] = await storedNamed(store, 'subject');
  if (!event) return { stored: 'none', frame };
  expect(event.meta.agentId).toBe('writer');
  const stored = normalizedJson(event) as StoredEvent;
  return { stored, frame, read: await readBack(schema, stored) };
}

/** A client starts a run with `body` as the payload of a `subject` event. */
async function requested({ schema, transient }: PayloadCase, body: unknown) {
  const Subject = AgentNetworkEvent.of('subject', schema, { transient });
  let seen: unknown = 'nothing';
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('reader')
          .listensTo([Subject])
          .emits([Done])
          .logic(async ({ triggerEvent, emit }) => {
            seen = shown(triggerEvent.payload);
            emit(Done.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Done);
    },
    { logger: quiet },
  );
  const api = network.expose(registerSSEStream({ triggerEvents: [Subject] }));
  const response = await FetchEndpoint.from(api, ids).handler()(post(body));
  if (response.status !== 200) return { status: response.status, body: await response.json() };
  await response.text();
  return { seen };
}

const named = (cases: Record<string, unknown> | undefined) => Object.entries(cases ?? {});

describe('event payloads', () => {
  const recorded = recording('payloads.json');

  for (const [name, payload] of Object.entries(payloads)) {
    test.each(
      named(payload.emits),
    )(`${name}: %s, stored, streamed and read back`, async (label, value) => {
      recorded.check(`${name}: ${label}`, await emitted(payload, value));
    });
  }
});

describe('event payloads 0.18 stored', () => {
  const recorded =
    jsonFile<Record<string, { stored?: StoredEvent; read?: unknown }>>('payloads.json');
  const kept = Object.entries(payloads).flatMap(([name, { schema, emits = {} }]) =>
    Object.keys(emits)
      .map((label) => ({ name: `${name}: ${label}`, schema, ...recorded[`${name}: ${label}`] }))
      .filter(({ stored }) => stored?.name === 'subject'),
  );

  // Without a difference: conversations stored then fold to the same values, whatever this version
  // would write.
  test.each(kept)('$name reads back as it did', async ({ schema, stored, read }) => {
    expect(await readBack(schema, stored as StoredEvent)).toEqual(read);
  });

  test('there are some of (nearly) every schema', () => {
    expect(kept.length).toBeGreaterThan(40);
  });
});

describe('request bodies', () => {
  const recorded = recording('requests.json');

  for (const [name, payload] of Object.entries(payloads)) {
    test.each(named(payload.bodies))(`${name}: %s`, async (label, body) => {
      recorded.check(`${name}: ${label}`, { sent: body, ...(await requested(payload, body)) });
    });
  }
});

/* ─── Tools ─── */

const Place = S.Struct({
  city: S.String.annotate({ description: 'City name' }),
  zip: S.optional(S.String),
}).annotate({ identifier: 'Place', description: 'A place' });

type Folder = { readonly name: string; readonly folders?: readonly Folder[] | undefined };
const Folder: S.Codec<Folder> = S.Struct({
  name: S.String,
  folders: S.optional(S.Array(S.suspend(() => Folder))),
}).annotate({ identifier: 'Folder' });

const tools: Record<string, { schema: S.Constraint; calls: Record<string, unknown> }> = {
  empty: { schema: S.Struct({}), calls: { value: {}, 'an unknown field': { a: 1 } } },
  'plain struct': {
    schema: S.Struct({
      query: S.String.annotate({ description: 'What to look for', examples: ['cats'] }),
      limit: S.Number,
      exact: S.Boolean,
    }).annotate({ description: 'Search options', title: 'Search' }),
    calls: {
      value: { query: 'x', limit: 1, exact: true },
      'an unknown field': { query: 'x', limit: 1, exact: true, more: 1 },
      wrong: { query: 1, limit: '1' },
      'not an object': 'x',
      'NaN as a string': { query: 'x', limit: 'NaN', exact: true },
    },
  },
  optional: {
    schema: S.Struct({
      a: S.optional(S.String),
      b: S.optional(S.Number.annotate({ description: 'B' })),
      c: S.optionalKey(S.String),
      d: S.Number.pipe(S.withDecodingDefaultType(Effect.succeed(5))),
      e: S.optional(S.Struct({ f: S.optional(S.Boolean) })),
    }),
    calls: {
      absent: {},
      present: { a: 'x', b: 1, c: 'y', d: 2, e: { f: true } },
      nulls: { a: null, b: null, c: null, d: null, e: { f: null } },
      wrong: { a: 1, e: { f: 'x' } },
    },
  },
  'null or': {
    schema: S.Struct({ a: S.NullOr(S.String), b: S.optional(S.NullOr(S.Number)) }),
    calls: { nulls: { a: null, b: null }, absent: {}, value: { a: 'x' } },
  },
  literals: {
    schema: S.Struct({
      one: S.Literal('only'),
      unit: S.Literals(['c', 'f']).annotate({ description: 'Unit' }),
      level: S.Literals([1, 2]),
      mixed: S.NullOr(S.Literals(['a', 1, true])),
      size: S.Enum(Size),
    }),
    calls: {
      value: { one: 'only', unit: 'c', level: 2, mixed: true, size: 'small' },
      wrong: { one: 'x', unit: 'k', level: 3, mixed: false, size: 'm' },
    },
  },
  'tagged union': {
    schema: S.Struct({ part: Part }),
    calls: {
      value: { part: { _tag: 'image', url: 'u', takenAt: AT } },
      wrong: { part: { _tag: 'video' } },
    },
  },
  'record, array, tuple': {
    schema: S.Struct({
      counts: S.Record(S.String, S.Number),
      list: S.Array(S.String).check(S.isMinLength(1), S.isMaxLength(3)),
      some: S.NonEmptyArray(S.Number),
      pair: S.Tuple([S.String, S.Number]),
      rest: S.TupleWithRest(S.Tuple([S.String]), [S.Number]),
    }),
    calls: {
      value: { counts: { a: 1 }, list: ['a'], some: [1], pair: ['a', 1], rest: ['a', 1, 2] },
      wrong: { counts: { a: 'b' }, list: [], some: [], pair: ['a'], rest: [1] },
    },
  },
  filters: {
    schema: S.Struct({
      int: S.Int,
      port: S.Int.check(S.isBetween({ minimum: 1, maximum: 65535 })),
      positive: S.Number.check(S.isGreaterThan(0)),
      code: S.String.check(S.isMinLength(2), S.isMaxLength(4)),
      slug: S.String.check(S.isPattern(/^[a-z-]+$/)),
      id: S.String.check(S.isUUID()),
      text: S.NonEmptyString,
      even: S.Number.check(S.makeFilter((n) => n % 2 === 0 || 'must be even')),
    }),
    calls: {
      value: {
        int: 1,
        port: 80,
        positive: 0.5,
        code: 'abc',
        slug: 'a-b',
        id: '7e57d004-2b97-4e7a-b45f-5387367791cd',
        text: 'x',
        even: 2,
      },
      wrong: { int: 1.5, port: 0, positive: 0, code: 'a', slug: 'A', id: 'x', text: '', even: 1 },
    },
  },
  transforming: {
    schema: S.Struct({
      at: S.Date.annotate({ description: 'When' }),
      until: S.optional(S.Date),
      n: S.NumberFromString,
      trimmed: S.Trim,
      big: S.BigInt,
      note: S.Option(S.String),
    }),
    calls: {
      value: { at: AT, n: '2', trimmed: ' x ', big: '12', note: { _tag: 'Some', value: 'x' } },
      nulls: { at: AT, until: null, n: '2', trimmed: 'x', big: '12', note: { _tag: 'None' } },
      wrong: { at: 'soon', until: 'later', n: 'x', trimmed: 1, big: 'x', note: 'x' },
      'a number': { at: AT, n: 2, trimmed: 'x', big: 12, note: { _tag: 'None' } },
    },
  },
  class: {
    schema: S.Struct({ money: Money }),
    calls: { value: { money: { cents: '5', currency: 'EUR' } }, wrong: { money: { cents: 5 } } },
  },
  'class as input': { schema: Money, calls: { value: { cents: '5', currency: 'EUR' } } },
  shared: {
    schema: S.Struct({ from: Place, to: Place, via: S.optional(S.Array(Place)) }),
    calls: { value: { from: { city: 'A' }, to: { city: 'B', zip: '1' }, via: [{ city: 'C' }] } },
  },
  recursive: {
    schema: S.Struct({ root: Folder }),
    calls: {
      value: { root: { name: 'a', folders: [{ name: 'b' }] } },
      nulls: { root: { name: 'a', folders: null } },
      wrong: { root: { name: 'a', folders: [{}] } },
    },
  },
  'recursive as input': {
    schema: Folder,
    calls: { value: { name: 'a', folders: [{ name: 'b' }] } },
  },
  open: {
    schema: S.Struct({
      any: S.Any,
      unknown: S.Unknown.annotate({ description: 'Anything' }),
      object: S.optional(S.ObjectKeyword),
      open: S.Record(S.String, S.Unknown),
    }),
    calls: {
      value: { any: 1, unknown: { a: null }, object: { b: 1 }, open: { c: [null] } },
      absent: { open: {} },
    },
  },
};

describe('tool schemas and calls', () => {
  // Every provider gets the same parameters, in its own envelope.
  const recorded = recording('tools.json', [
    '.openAI[0].function.parameters',
    '.anthropic[0].input_schema',
    '.aiSdk.subject.inputSchema.jsonSchema',
  ]);

  test.each(Object.entries(tools))('%s: what each provider formatter gives', (name, { schema }) => {
    const tool = Tool.of({ name: 'subject', description: 'A tool' })
      .input(schema)
      .output(S.String)
      .define(() => 'ok');

    recorded.check(`${name}: schema`, {
      openAI: toOpenAITools([tool]),
      anthropic: toAnthropicTools([tool]),
      aiSdk: toAiSdkTools([tool.bind({ layers: {} })], {
        jsonSchema: (parameters: unknown) => ({ jsonSchema: parameters }),
      }),
    });
  });

  for (const [name, { schema, calls }] of Object.entries(tools)) {
    test.each(named(calls))(`${name}: called with %s`, async (label, input) => {
      let seen: unknown = 'nothing';
      const tool = Tool.of({ name: 'subject', description: 'A tool' })
        .input(schema)
        .output(S.String)
        .define(({ input: decoded }) => {
          seen = shown(decoded);
          return 'ok';
        })
        .bind({ layers: {} });

      const result = await tool.executeForModel(input);

      recorded.check(
        `${name}: called with ${label}`,
        result.ok ? { input, seen } : { input, error: result.error },
      );
    });
  }
});

/** What a tool returns (`define`) and what its caller gets, by output schema. */
const outputs: Record<string, { schema: S.Constraint; returns: Record<string, unknown> }> = {
  'plain struct': {
    schema: S.Struct({ a: S.String, b: S.optional(S.Number) }),
    returns: { value: { a: 'x' }, 'an unknown field': { a: 'x', more: 1 }, wrong: { a: 1 } },
  },
  transforming: {
    schema: S.Struct({ at: S.Date, n: S.NumberFromString }),
    returns: { encoded: { at: AT, n: '2' }, decoded: { at, n: 2 } },
  },
  class: {
    schema: Money,
    returns: {
      encoded: { cents: '5', currency: 'EUR' },
      decoded: new Money({ cents: 5, currency: 'EUR' }),
    },
  },
  unknown: { schema: S.Unknown, returns: { date: { at, a: undefined }, nothing: undefined } },
};

describe('tool outputs', () => {
  const recorded = recording('tool-outputs.json');

  for (const [name, { schema, returns }] of Object.entries(outputs)) {
    test.each(named(returns))(`${name}: %s`, async (label, value) => {
      const tool = Tool.of({ name: 'subject', description: 'A tool' })
        .input(S.Struct({}))
        .output(schema)
        .define(() => value as never)
        .bind({ layers: {} });

      const got = await tool.execute({}).then(
        (output) => ({ output: shown(output) }),
        (error: Error) => ({ error: error.message }),
      );

      recorded.check(`${name}: ${label}`, got);
    });
  }
});

/* ─── Checkpoints ─── */

describe('compaction checkpoints', () => {
  const recorded = recording('checkpoints.json');
  const Said = AgentNetworkEvent.of(
    'said',
    S.Struct({ id: S.String, at: S.Date, extra: S.Unknown }),
  );

  const Ledger = ContextFold.of('ledger', {
    state: S.Struct({
      summary: S.Option(S.String),
      hint: S.optional(S.String),
      lines: S.Array(S.Struct({ id: S.String, at: S.Date, money: Money, extra: S.Unknown })),
    }),
    version: 2,
  })
    .initial(() => ({ summary: Option.none(), lines: [] }))
    .on(Said, (state, { payload }) => ({
      ...state,
      lines: [...state.lines, { ...payload, money: new Money({ cents: 5, currency: 'EUR' }) }],
    }));

  const Conversation = SegmentedFold.of('conversation', {
    data: S.Struct({ kind: S.Literal('said'), at: S.Date, note: S.optional(S.String) }),
    summary: S.String,
    tag: 'kind',
  }).open(Said, ({ payload }) => ({
    id: payload.id,
    data: { kind: 'said', at: payload.at, note: undefined },
  }));

  /** Says `id`, reads both folds (`reads`) and, with `compact`, compacts them. */
  const network = (store: AgentNetworkStore, reads: unknown[], compact: boolean) =>
    AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
        registerAgent(
          Agent.of('keeper')
            .listensTo([Said])
            .emits([Done])
            .folds([Ledger, Conversation])
            .logic(async ({ folds, emit }) => {
              reads.push(shown(await folds.ledger()), shown(await folds.conversation()));
              if (compact) {
                await folds.ledger.compact((state) => ({
                  ...state,
                  summary: Option.some('so far'),
                  hint: undefined,
                }));
                await folds.conversation.compact((state) => ({
                  summary: 'so far',
                  segments: state.segments,
                }));
              }
              emit(Done.make({}));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(createChannel('client').proxy(proxy.sse()));
        endsOn(Done);
      },
      { store, logger: quiet },
    );

  const say = async (store: AgentNetworkStore, id: string, compact: boolean) => {
    const reads: unknown[] = [];
    const api = network(store, reads, compact).expose(registerSSEStream({ triggerEvents: [Said] }));
    const next = FetchEndpoint.from(api, { ...ids, requestToRunId: () => `run-${id}` });
    await (await next.handler()(post({ id, at: AT, extra: { at: AT } }))).text();
    return reads;
  };

  test('are stored as recorded', async () => {
    const store = createInMemoryNetworkStore();
    await say(store, 'a', true);
    const { events } = await store.readContext(key);

    recorded.check(
      'stored',
      events.filter(isFoldCheckpointEvent).map((event) => normalizedJson(event)),
    );
  });

  test('restore the recorded state, and fold what came after on top', async () => {
    const store = createInMemoryNetworkStore();
    for (const [index, stored] of (recorded.get('stored') as StoredEvent[]).entries()) {
      const payload = { ...(stored.payload as object), through: null };
      // Recorded without its id, and a store keeps two events with one id once.
      const meta = { ...stored.meta, eventId: `stored-${index}` };
      await store.append(key, { ...stored, meta, payload });
    }

    recorded.check('read', await say(store, 'b', false));
  });
});
