import { Option, Result, type Schema as S } from 'effect';
import {
  decodeJson,
  type JsonCodec,
  jsonCodecOf,
  pathOf,
  REDACTED_ON_THE_WIRE,
  wireCodecOf,
} from '../json-codec.js';
import { toValidationIssues } from '../validation-issue.js';

/**
 * What the store holds: the runtime appends each durable event as a deep-frozen JSON copy, its
 * payload encoded with the JSON codec of its event's schema (see `json-codec.ts`); folds decode it
 * again on read. This file holds the copy, and the stored and the streamed form of a payload.
 */

/**
 * @internal `toStoredJson` was given a value JSON cannot represent as it is: `what` there is at
 * `path` (`user.id`, `tags[1]`; `''` is the root). `cause`: what a getter or a `toJSON` threw.
 */
export class NotJsonCompatibleError extends Error {
  readonly _tag = 'NotJsonCompatibleError' as const;

  constructor(
    readonly path: string,
    readonly what: string,
    readonly cause?: unknown,
  ) {
    super(`${path === '' ? 'the value' : `the value at ${path}`} is not JSON-compatible: ${what}`);
    this.name = 'NotJsonCompatibleError';
  }
}

/**
 * An event published from outside the network (`plane.publish`, `publishToChannels`,
 * `publishAndAwait`, a proxy's `publish` / `withMeta(...).publish` / `publishInbound`) carries a
 * payload the store cannot keep: durable events are stored as JSON, encoded with their event's
 * schema, and JSON cannot hold `found` at `path` (an instance of a class without a `toJSON`, such
 * as a `Map` or `Error` under `S.Unknown`; a symbol; a value whose `toJSON` form its schema does not
 * read back, such as an instance under `S.instanceOf(...)`). Nothing was published: no agent saw
 * it, nothing was stored, and its run goes on. `expose()` answers such a start event with a 400.
 */
export class NonJsonPayloadError extends Error {
  /** Discriminant for `catch` / Effect error handling. */
  readonly _tag = 'NonJsonPayloadError' as const;

  constructor(
    /** The event that was not published. */
    readonly eventName: string,
    /** Where in the payload: `user.id`, `tags[1]`; `''` is the payload itself. */
    readonly path: string,
    /** What JSON cannot hold there, e.g. `a Map` or `a bigint` (never the value itself). */
    readonly found: string,
  ) {
    super(
      `Published ${JSON.stringify(eventName)} with a payload that is not JSON-compatible: ` +
        `${found} at ${path === '' ? '(root)' : path} (events are stored as JSON, encoded with ` +
        'their schema); nothing was published',
    );
    this.name = 'NonJsonPayloadError';
  }
}

/** Every object `toStoredJson` produced: deep-frozen JSON, safe to share as it is. */
const storedJsonObjects = new WeakSet<object>();

/**
 * `a Date`, `an Error`, `a Point`, `an Option`: an object JSON would not keep as it is, by its
 * class; `an object` for a plain one (or one without a name).
 */
function describeObject(value: object): string {
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype === Object.prototype || prototype === null) return 'an object';
  if (Option.isOption(value)) return 'an Option';
  if (Result.isResult(value)) return 'a Result';
  const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
  if (typeof name === 'string' && name !== '' && name !== 'Object') {
    return `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name}`;
  }
  return 'an object';
}

/** A value the copy turned into something else by calling its `toJSON` (`what`: e.g. `a Date`). */
type Converted = { readonly path: string; readonly what: string };

/**
 * The JSON copy of `value` (at `path`, under `key` in its parent, as `JSON.stringify` passes it to
 * `toJSON`); each value it changed is added to `converted`. `callToJSON` is false for what a
 * `toJSON` returned: like `JSON.stringify`, the copy asks each value once.
 */
function copy(
  value: unknown,
  path: string,
  key: string,
  ancestors: Set<object>,
  converted: Converted[],
  callToJSON = true,
): unknown {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw new NotJsonCompatibleError(path, String(value));
      return value;
    case 'object': {
      if (value === null || storedJsonObjects.has(value)) return value;
      if (ancestors.has(value)) throw new NotJsonCompatibleError(path, 'a circular reference');
      const toJSON = callToJSON && (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        // As JSON.stringify: a Date becomes its ISO string, a Decimal its own form.
        const what = describeObject(value);
        converted.push({ path, what });
        let returned: unknown;
        try {
          returned = toJSON.call(value, key);
        } catch (error) {
          throw new NotJsonCompatibleError(path, `${what} whose toJSON threw`, error);
        }
        // JSON.stringify would write its fields; the copy does not guess what those are worth.
        if (returned === value) {
          throw new NotJsonCompatibleError(path, `${what} whose toJSON returns itself`);
        }
        ancestors.add(value);
        const json = copy(returned, path, key, ancestors, converted, false);
        ancestors.delete(value);
        return json;
      }
      const prototype = Object.getPrototypeOf(value) as unknown;
      const isArray = Array.isArray(value) && prototype === Array.prototype;
      if (!isArray && prototype !== Object.prototype && prototype !== null) {
        throw new NotJsonCompatibleError(path, describeObject(value));
      }
      ancestors.add(value);
      let result: object;
      if (isArray) {
        const list = value as readonly unknown[];
        const items: unknown[] = [];
        for (let index = 0; index < list.length; index++) {
          const at = pathOf(path, index);
          const item = copy(list[index], at, String(index), ancestors, converted);
          if (item === undefined) throw new NotJsonCompatibleError(at, 'undefined');
          items.push(item);
        }
        result = items;
      } else {
        // `Object.fromEntries` defines properties: a `__proto__` key stays data, as in JSON.parse.
        const entries: Array<[string, unknown]> = [];
        for (const name of Object.keys(value)) {
          const at = pathOf(path, name);
          let field: unknown;
          try {
            field = (value as Record<string, unknown>)[name];
          } catch (error) {
            throw new NotJsonCompatibleError(at, 'a getter that threw', error);
          }
          // As JSON.stringify: an undefined property (e.g. an absent optional field) is left out,
          // also one a toJSON returned. Decoding reads a missing key as undefined.
          const json = field === undefined ? field : copy(field, at, name, ancestors, converted);
          if (json !== undefined) entries.push([name, json]);
        }
        result = Object.fromEntries(entries);
      }
      ancestors.delete(value);
      Object.freeze(result);
      storedJsonObjects.add(result);
      return result;
    }
    case 'undefined':
      // Only at the root: a missing payload (a property of the stored event JSON leaves out).
      return value;
    case 'bigint':
      throw new NotJsonCompatibleError(path, 'a bigint');
    case 'symbol':
      throw new NotJsonCompatibleError(path, 'a symbol');
    default:
      throw new NotJsonCompatibleError(path, 'a function');
  }
}

/** `copy` from the root: the JSON copy, and the values whose `toJSON` it called. */
function copyToJson(value: unknown): { readonly json: unknown; readonly converted: Converted[] } {
  const converted: Converted[] = [];
  return { json: copy(value, '', '', new Set(), converted), converted };
}

/**
 * @internal A deep-frozen copy of `value` as JSON represents it: what `JSON.parse(JSON.stringify(
 * value))` gives (`toJSON` called, so a `Date` is its ISO string; undefined properties left out;
 * a `__proto__` key kept as data), without sharing an object with `value`. Throws
 * `NotJsonCompatibleError` for what JSON cannot represent as it is: instances of classes without
 * a `toJSON` (`Map`, `Set`, `Error`, ...), bigints, functions, symbols, non-finite numbers,
 * `undefined` in arrays, cycles, a getter or a `toJSON` that throws (the error is its `cause`). A
 * value it produced itself is returned as it is (it is frozen).
 */
export function toStoredJson(value: unknown): unknown {
  return copyToJson(value).json;
}

/** `fn()`, with a `NotJsonCompatibleError` it throws as a failure; anything else is thrown. */
function notJsonAsFailure<A>(fn: () => A): Result.Result<A, NotJsonCompatibleError> {
  try {
    return Result.succeed(fn());
  } catch (error) {
    if (error instanceof NotJsonCompatibleError) return Result.fail(error);
    throw error;
  }
}

/**
 * @internal `toStoredJson(value)` as a Result: the copy, or the `NotJsonCompatibleError` for a
 * value JSON cannot represent. Anything else thrown while copying (a `Proxy` whose traps throw)
 * is thrown.
 */
export function storedJsonOf(value: unknown): Result.Result<unknown, NotJsonCompatibleError> {
  return notJsonAsFailure(() => toStoredJson(value));
}

/**
 * @internal The JSON copy of `value` when that is plain data. A failure too for what JSON holds as
 * something else, such as a `Date`: who reads it back would not get what was given.
 */
export function plainJsonOf(value: unknown): Result.Result<unknown, NotJsonCompatibleError> {
  return Result.flatMap(
    notJsonAsFailure(() => copyToJson(value)),
    ({ json, converted: [first] }) =>
      first
        ? Result.fail(new NotJsonCompatibleError(first.path, first.what))
        : Result.succeed(json),
  );
}

/** True when the value at path `inner` is the one at `outer` or part of it. */
const within = (inner: string, outer: string): boolean =>
  outer === '' || inner === outer || inner.startsWith(`${outer}.`) || inner.startsWith(`${outer}[`);

/**
 * @internal The stored form of `encoded`, a payload (or state) encoded with `schema`: its JSON
 * copy (see `toStoredJson`). The codec passes what the schema leaves open as it is, so the copy
 * calls `toJSON` where such a value has one, as JSON does (a `Date` under `S.Unknown` becomes its
 * ISO string); when it called any, the copy is decoded with `schema` again, so nothing is stored
 * that reads back as something else: a decode issue about such a value (e.g. an instance under
 * `S.instanceOf(...)`, which its JSON is not) is a `NotJsonCompatibleError` naming it and its path.
 * For issues no `toJSON` caused (the payload would not decode anyway; folds skip it), the copy. A
 * failure too for what JSON cannot hold at all (see `toStoredJson`); anything else thrown is
 * thrown. Leaving undefined properties out needs no check: reading takes a missing key for one.
 */
export function storedFormOf(
  schema: S.Constraint,
  encoded: unknown,
): Result.Result<unknown, NotJsonCompatibleError> {
  return Result.flatMap(
    notJsonAsFailure(() => copyToJson(encoded)),
    ({ json, converted }) => {
      if (converted.length === 0) return Result.succeed(json);
      const decoded = decodeJson(schema, json, { errors: 'all' });
      if (Result.isSuccess(decoded)) return Result.succeed(json);
      const issues = toValidationIssues(decoded.failure);
      const broken = converted.find(({ path }) =>
        issues.some((issue) => within(issue.path, path) || within(path, issue.path)),
      );
      return broken
        ? Result.fail(new NotJsonCompatibleError(broken.path, broken.what))
        : Result.succeed(json);
    },
  );
}

type PayloadForm = Result.Result<unknown, NotJsonCompatibleError | S.SchemaError>;

/** `value` written with `codec` (of `schema`) as a frozen JSON copy (see `storedFormOf`). */
function formOf(schema: S.Constraint, codec: JsonCodec, value: unknown): PayloadForm {
  // Where nothing transforms, a value is its own JSON form, but for a number or a bigint JSON
  // holds as text: that one is left to the codec.
  const asItIs = codec.transforms ? undefined : storedFormOf(schema, value);
  if (asItIs && Result.isSuccess(asItIs)) return asItIs;
  const encoded = codec.encode(value);
  if (Result.isSuccess(encoded)) return storedFormOf(schema, encoded.success);
  return asItIs ?? encoded;
}

/**
 * @internal The stored form of the payload `value`: encoded with the JSON codec of `schema`, as a
 * frozen JSON copy (see `storedFormOf`). Fails with the `SchemaError` when `schema` cannot encode
 * it, with a `NotJsonCompatibleError` for what JSON cannot hold.
 */
export function storedPayloadOf(schema: S.Constraint, value: unknown): PayloadForm {
  return formOf(schema, jsonCodecOf(schema), value);
}

/**
 * @internal The JSON form of `value` for those who may not see its secrets: each Redacted value is
 * `"<redacted>"` (see `wireCodecOf`). Fails as `storedPayloadOf` does.
 */
export function sentFormOf(schema: S.Constraint, value: unknown): PayloadForm {
  return formOf(schema, wireCodecOf(schema), value);
}

/**
 * @internal The payload `value` (of an event not stored, e.g. transient) as it is sent: its
 * `sentFormOf`. One without a JSON form is sent as it is, unless the schema holds a Redacted value:
 * which part of the payload holds the secret is unknown then, so all of it is sent as
 * `"<redacted>"` (failing closed).
 */
export function wirePayloadOf(schema: S.Constraint, value: unknown): unknown {
  const sent = sentFormOf(schema, value);
  if (Result.isSuccess(sent)) return sent.success;
  return wireCodecOf(schema) === jsonCodecOf(schema) ? value : REDACTED_ON_THE_WIRE;
}
