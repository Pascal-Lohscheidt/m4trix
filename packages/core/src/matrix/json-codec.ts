import {
  Effect,
  Option,
  Result,
  Schema as S,
  SchemaAST as AST,
  SchemaGetter,
  type SchemaIssue,
  SchemaTransformation,
} from 'effect';
import { declarationName } from './schema-text.js';

/**
 * The one rule for schemas: what leaves or enters the process is JSON, made by one JSON codec per
 * schema. The store, the SSE stream, requests, tool calls and fold checkpoints exchange that form;
 * agents, folds and tools see the decoded value.
 *
 * The codec is Effect's (`S.toCodecJson`: a declaration's `toCodecJson` or `toCodec` annotation, so
 * a `Date` is its ISO string and a `Map` its entries), with these differences:
 *
 * - What a schema leaves open (`S.Unknown`, `S.Any`) or has no JSON form for (a class of the
 *   app's, a symbol) passes as it is, where Effect's codec throws. `toStoredJson` decides what of it
 *   JSON can hold.
 * - An undefined property is left out, not written as `null`. Reading accepts `null` and a missing
 *   key where a property may be absent or undefined: models send `null` for optional arguments. A
 *   union takes care that no key counts as left out which another member put there (`asWritten`).
 * - Next to text in a union, a value must not be taken for the text, or the text for it: a bigint or
 *   a number has no text form there (`"12"`, `"NaN"`), bytes are a list, and a declaration that is
 *   text (`S.Date`) is read only from exactly what it writes.
 * - What core 0.18 stored on Effect 3 is read where Effect 4 writes another form (`FROM_0_18`).
 */

/** @internal A schema that needs no services: what core can decode and encode with. */
export type PureSchema<A = unknown, I = unknown> = S.ConstraintCodec<A, I>;

/** @internal The path of `key` in the value at `parent`: `user.id`, `tags[1]`; `''` is the root. */
export const pathOf = (parent: string, key: string | number): string =>
  typeof key === 'number' ? `${parent}[${key}]` : parent === '' ? key : `${parent}.${key}`;

/** The id of a declaration of Effect's own (`effect/schema/Date`). */
const effectIdOf = (ast: AST.Declaration): unknown =>
  (ast.annotations?.representation as { id?: unknown } | undefined)?.id;

/* ─── Walking a schema ─── */

/** What a part is made into; `property`: it is the type of a named property. */
type Visit = (part: AST.AST, path: string, property?: boolean) => AST.AST;

/**
 * `ast` with `changes`, as Effect's own derivations copy a node: same kind, checks, annotations and
 * optionality.
 */
const withChanges = <A extends AST.AST>(ast: A, changes: Partial<A>): A =>
  Object.assign(Object.create(Object.getPrototypeOf(ast) as object) as A, ast, changes);

/**
 * `ast` with each part a value of it (at `path`) is made of replaced by what `visit` returns for
 * it; `ast` itself when none changed. `[*]` in a path is any item. A recursive schema is walked
 * once: `suspended` holds the suspensions seen so far.
 */
function mapParts(
  ast: AST.AST,
  path: string,
  visit: Visit,
  suspended: Map<AST.AST, AST.AST>,
): AST.AST {
  const each = <T extends AST.AST>(parts: ReadonlyArray<T>, at: (index: number) => string) => {
    const mapped = parts.map((part, index) => visit(part, at(index)));
    return mapped.some((part, index) => part !== parts[index]) ? mapped : parts;
  };
  switch (ast._tag) {
    case 'Declaration': {
      const typeParameters = each(ast.typeParameters, () => path);
      return typeParameters === ast.typeParameters ? ast : withChanges(ast, { typeParameters });
    }
    case 'Union': {
      const types = each(ast.types, () => path);
      return types === ast.types ? ast : withChanges(ast, { types });
    }
    case 'Arrays': {
      const elements = each(ast.elements, (index) => pathOf(path, index));
      const rest = each(ast.rest, () => `${path}[*]`);
      return elements === ast.elements && rest === ast.rest
        ? ast
        : withChanges(ast, { elements, rest });
    }
    case 'Objects': {
      const propertySignatures = ast.propertySignatures.map((property) => {
        const type = visit(property.type, pathOf(path, String(property.name)), true);
        return type === property.type ? property : new AST.PropertySignature(property.name, type);
      });
      const indexSignatures = ast.indexSignatures.map((index) => {
        const type = visit(index.type, `${path}[*]`);
        return type === index.type ? index : new AST.IndexSignature(index.parameter, type);
      });
      const changed =
        propertySignatures.some((property, at) => property !== ast.propertySignatures[at]) ||
        indexSignatures.some((index, at) => index !== ast.indexSignatures[at]);
      return changed ? withChanges(ast, { propertySignatures, indexSignatures }) : ast;
    }
    case 'Suspend': {
      const known = suspended.get(ast);
      if (known) return known;
      const result = withChanges(ast, { thunk: () => visit(ast.thunk(), path) });
      suspended.set(ast, result);
      // Walked now too, for what `visit` collects.
      visit(ast.thunk(), path);
      return result;
    }
    default:
      return ast;
  }
}

/** The link to the encoded side of `ast`; `undefined` when it is its own encoded side. */
const lastLinkOf = (ast: AST.AST): AST.Link | undefined => ast.encoding?.[ast.encoding.length - 1];

const withLinks = (ast: AST.AST, links: ReadonlyArray<AST.Link>): AST.AST =>
  withChanges(ast, { encoding: links.length > 0 ? (links as AST.Encoding) : undefined });

/** `ast`, which has an encoding, with `change` of what its last link leads to. */
function withLastLinkTo(ast: AST.AST, change: (to: AST.AST) => AST.AST): AST.AST {
  const links = [...(ast.encoding as AST.Encoding)];
  const last = links.pop() as AST.Link;
  const to = change(last.to);
  if (to === last.to) return ast;
  return withLinks(ast, [...links, new AST.Link(to, last.transformation)]);
}

/** `ast` with the end of its encoding (`ast` itself without one) replaced by `change(end)`. */
const atEncodedEnd = (ast: AST.AST, change: (end: AST.AST) => AST.AST): AST.AST =>
  ast.encoding ? withLastLinkTo(ast, (to) => atEncodedEnd(to, change)) : change(ast);

/** What `look` first finds in the schema of `ast`, both sides of transformations included. */
function findIn<T>(
  ast: AST.AST,
  look: (ast: AST.AST, path: string) => T | undefined,
  path = '',
): T | undefined {
  const suspended = new Map<AST.AST, AST.AST>();
  let found: T | undefined;
  const visit: Visit = (part, at) => {
    found ??= look(part, at);
    if (found === undefined) mapParts(part, at, visit, suspended);
    for (const link of part.encoding ?? []) visit(link.to, at);
    return part;
  };
  visit(ast, path);
  return found;
}

/* ─── Redacted ─── */

/** True for an `S.Redacted` node, also the decoded side of `S.RedactedFromValue`. */
const isRedacted = (ast: AST.AST): boolean =>
  AST.isDeclaration(ast) && effectIdOf(ast) === 'effect/schema/Redacted';

/**
 * @internal Where `schema` holds an `S.Redacted` (or `S.RedactedFromValue`) value, anywhere: nested,
 * optional, in a union member, a class, an `Option`, behind a suspension. The first such place
 * (`path`, `''` the root, `[*]` any item); `undefined` when there is none. Its JSON form is the
 * secret in clear, so the wiring check refuses it in durable events (`durable-event-redacted`).
 */
export function redactedIn(schema: S.Constraint): { readonly path: string } | undefined {
  return findIn(schema.ast, (ast, path) => (isRedacted(ast) ? { path } : undefined));
}

const holdsRedacted = (ast: AST.AST): boolean =>
  findIn(ast, (part) => isRedacted(part) || undefined) === true;

/** What a Redacted value is sent as: what `JSON.stringify` writes for one, never the secret. */
export const REDACTED_ON_THE_WIRE = '<redacted>';

/** `ast` (a value holding a secret) encoded as `"<redacted>"`; it never decodes back. */
const sentRedacted = (ast: AST.AST): AST.AST =>
  AST.decodeTo(
    optionalLike(ast, new AST.Literal(REDACTED_ON_THE_WIRE)),
    AST.toType(ast),
    SchemaTransformation.makeTransformation<unknown, string>({
      decode: SchemaGetter.forbidden(() => 'a redacted value never decodes'),
      encode: SchemaGetter.transform(() => REDACTED_ON_THE_WIRE),
    }),
  );

/* ─── The JSON form ─── */

/** `to`, an optional key where `ast` is one. */
const optionalLike = (ast: AST.AST, to: AST.AST): AST.AST =>
  AST.isOptional(ast) ? S.optionalKey(S.make(to)).ast : to;

type JsonLink = (typeParameters: ReadonlyArray<S.Constraint>) => AST.Link | undefined;

/** The annotation that gives a declaration its JSON form (`S.Date`, a class, ...). */
const jsonLinkOf = (ast: AST.Declaration): JsonLink | undefined => {
  const annotation = ast.annotations?.toCodecJson ?? ast.annotations?.toCodec;
  return typeof annotation === 'function' ? (annotation as JsonLink) : undefined;
};

/** What the annotation says for `ast`: the link to its JSON form. */
const jsonLinkFor = (ast: AST.Declaration): AST.Link | undefined =>
  jsonLinkOf(ast)?.(ast.typeParameters.map((type) => S.make(AST.toEncoded(type))));

/** True for a bigint or a number: JSON holds them, or some of them (`NaN`), as text. */
const isNumeric = (ast: AST.AST): boolean =>
  !ast.encoding &&
  (ast._tag === 'Number' ||
    ast._tag === 'BigInt' ||
    (ast._tag === 'Literal' && typeof ast.literal === 'bigint'));

/** True when the JSON form of `ast` may be any text, or is not known here. */
function mayBeText(ast: AST.AST): boolean {
  const link = lastLinkOf(ast);
  if (link) return mayBeText(link.to);
  switch (ast._tag) {
    case 'Union':
      return ast.types.some(mayBeText);
    case 'Declaration': {
      const json = jsonLinkFor(ast)?.to;
      return json === undefined || mayBeText(json);
    }
    case 'String':
    case 'TemplateLiteral':
    case 'Suspend':
    case 'Unknown':
    case 'Any':
      return true;
    default:
      return false;
  }
}

/**
 * True for a declaration whose JSON form is text it can tell from other text (`S.Date`), and for a
 * union in which nothing else is text. Not for a secret: any text may be one.
 */
function isDeclaredText(ast: AST.AST): boolean {
  if (AST.isUnion(ast)) {
    const texts = ast.types.filter(mayBeText);
    return texts.length > 0 && texts.every(isDeclaredText);
  }
  return (
    AST.isDeclaration(ast) &&
    !ast.encoding &&
    jsonLinkFor(ast) !== undefined &&
    mayBeText(ast) &&
    !holdsRedacted(ast)
  );
}

/**
 * `S.Number` in JSON: the number, and `"NaN"`, `"Infinity"` or `"-Infinity"` as Effect writes them.
 * A link of its own, for messages: Effect's says a string should have been one of these three.
 */
const NON_FINITE = new Map(
  [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map((n) => [String(n), n]),
);
const numberInJson = SchemaTransformation.makeTransformation<unknown, unknown>({
  decode: SchemaGetter.transform((json) => NON_FINITE.get(json as string) ?? json),
  encode: SchemaGetter.transform((n) => (Number.isFinite(n) ? n : String(n))),
});
/**
 * The links of core's own, whose JSON end is anything (see `jsonEndOf`): `numberInJson` and what
 * `readingJson` makes, before the node itself, and what `asWritten` makes, for the union it is given.
 */
const coreLinks = new WeakMap<object, AST.AST | 'itself'>([[numberInJson, 'itself']]);

/** `json` (without an encoding) preceded, on reading, by `decode` of what arrived (`from`). */
function readingJson(
  from: AST.AST,
  json: AST.AST,
  decode: SchemaGetter.Getter<unknown, unknown>,
  encode: SchemaGetter.Getter<unknown, unknown> = SchemaGetter.passthrough(),
): AST.AST {
  const transformation = SchemaTransformation.makeTransformation({ decode, encode });
  coreLinks.set(transformation, 'itself');
  return AST.decodeTo(from, json, transformation);
}

/** Whether the JSON of `ast` may be undefined: its key is missing then, also a required one. */
function mayBeUndefined(ast: AST.AST): boolean {
  const end = jsonEndOf(ast);
  switch (end._tag) {
    case 'Union':
      return end.types.some(mayBeUndefined);
    case 'Suspend':
      return mayBeUndefined(end.thunk());
    case 'Undefined':
    case 'Void':
    case 'Unknown':
    case 'Any':
      return true;
    default:
      return false;
  }
}

/** A parse option of core's own: only what is written now is read, no missing key and no old form. */
const EXACTLY = Symbol('exactly');
type Reading = AST.ParseOptions & { readonly [EXACTLY]?: true };

/**
 * `ast`, derived from the property type `type`, read leniently at its JSON end: a `null` it does not
 * know is an absent value, and so is a missing key of a property that may be undefined. Written
 * unchanged: the JSON copy leaves undefined properties out.
 */
function readingAbsent(type: AST.AST, ast: AST.AST): AST.AST {
  const json = jsonEndOf(ast);
  const optional = AST.isOptional(json);
  // Asked of `type`: what a suspension in `ast` leads to may not be derived yet.
  if (!optional && !mayBeUndefined(type)) return ast;
  const absent = optional ? Option.none() : Option.some(undefined);
  // Compiled when a null arrives: `json` may lead to a suspension that is not walked yet.
  let knowsNull: boolean | undefined;
  const isAbsent = (value: unknown): boolean => {
    if (value !== null) return false;
    knowsNull ??= Result.isSuccess(S.decodeUnknownResult(S.make<PureSchema>(json))(null));
    return !knowsNull;
  };
  const read = SchemaGetter.transformOptionalEffect<unknown, unknown>((given, options: Reading) => {
    if (Option.isNone(given)) return Effect.succeed(options[EXACTLY] ? given : absent);
    return Effect.succeed(isAbsent(given.value) ? absent : given);
  });
  // A required key that is missing in a value stays an issue: a union finds the value's member by it.
  const write = optional ? undefined : SchemaGetter.required<unknown>();
  return atEncodedEnd(ast, (end) => readingJson(S.optionalKey(S.Any).ast, end, read, write));
}

/** What may be an object or a list in JSON. */
const COMPOUND = new Set<AST.AST['_tag']>([
  'Arrays',
  'Objects',
  'Union',
  'Suspend',
  'Declaration',
  'Unknown',
  'Any',
]);

/** True when more is read as a value of `ast` than what is written for one. */
const isReadLeniently = (ast: AST.AST): boolean =>
  findIn(ast, (part) => {
    if (AST.isDeclaration(part)) return FROM_0_18.has(effectIdOf(part)) || undefined;
    const properties = AST.isObjects(part) ? part.propertySignatures : [];
    return (
      properties.some(({ type }) => !AST.isOptional(jsonEndOf(type)) && mayBeUndefined(type)) ||
      undefined
    );
  }) === true;

const effectOf = <A>(
  parsed: Result.Result<A, S.SchemaError>,
): Effect.Effect<A, SchemaIssue.Issue> =>
  Effect.fromResult(Result.mapError(parsed, ({ issue }) => issue));

/**
 * `union` (derived), read by the member that wrote the value. The first one that takes it could be
 * another, with a key left out: `{ value: undefined }` for `{ error: 'no' }`. So one that takes it
 * exactly goes first, then one that knows all of its keys. Only what was stored before its schema
 * lost a field, or a request that says too much, is left to the first that takes it at all.
 */
function asWritten(union: AST.AST): AST.AST {
  const schema = S.make<PureSchema>(union);
  const transformation = SchemaTransformation.makeTransformation<unknown, unknown>({
    decode: SchemaGetter.transformEffect((json, options: Reading) => {
      const read = (how?: Reading) => S.decodeUnknownResult(schema)(json, { ...options, ...how });
      // Inside of a union that is read one of these ways, this one is too.
      if (options[EXACTLY] || options.onExcessProperty === 'error') return effectOf(read());
      return effectOf(
        read({ [EXACTLY]: true }).pipe(
          Result.orElse(() => read({ onExcessProperty: 'error' })),
          Result.orElse(() => read()),
        ),
      );
    }),
    encode: SchemaGetter.transformEffect((value, options) =>
      effectOf(S.encodeUnknownResult(schema)(value, options)),
    ),
  });
  coreLinks.set(transformation, union);
  const { annotations, context } = union;
  return AST.decodeTo(
    optionalLike(union, AST.any),
    withChanges(AST.any, { annotations, context }),
    transformation,
  );
}

const toBase64 = S.encodeSync(S.Uint8ArrayFromBase64);
const isByte = (json: unknown): boolean =>
  Number.isInteger(json) && Number(json) >= 0 && Number(json) <= 255;
const BYTES = 'effect/schema/Uint8Array';
/** Bytes next to text: any text could be their base64. */
const BYTES_AS_LIST = new AST.Link(
  S.Array(S.Int.check(S.isBetween({ minimum: 0, maximum: 255 }))).ast,
  SchemaTransformation.makeTransformation<unknown, unknown>({
    decode: SchemaGetter.transform((list) => Uint8Array.from(list as ReadonlyArray<number>)),
    encode: SchemaGetter.transform((bytes) => [...(bytes as Uint8Array)]),
  }),
);
type Tagged = { readonly _tag?: unknown; readonly [field: string]: unknown };

/**
 * What core 0.18 stored (with Effect 3) for the types Effect 4 writes otherwise, as Effect 4 writes
 * it: bytes were the list of them, a duration's amount was named by its unit, and `S.Result` was
 * `S.Either`. Only read: conversations stored then still fold.
 */
const FROM_0_18 = new Map<unknown, (json: unknown) => unknown>([
  [
    BYTES,
    (json) => (Array.isArray(json) && json.every(isByte) ? toBase64(Uint8Array.from(json)) : json),
  ],
  [
    'effect/schema/Duration',
    (json) => {
      const { _tag, millis, nanos } = Object(json) as Tagged;
      const value = millis ?? nanos;
      return value === undefined ? json : { _tag, value };
    },
  ],
  [
    'effect/schema/Result',
    (json) => {
      const { _tag, right, left } = Object(json) as Tagged;
      if (_tag === 'Right') return { _tag: 'Success', success: right };
      return _tag === 'Left' ? { _tag: 'Failure', failure: left } : json;
    },
  ],
]);

/**
 * True for the text of `S.fromJsonString(...)` (told by its annotations, also when optional).
 * What that text holds is JSON too, so it gets the JSON form as well: with Effect's codec
 * `S.fromJsonString(S.Struct({ at: S.Date }))` writes a text it does not read back.
 */
const isJsonText = (ast: AST.AST): boolean => ast.annotations === JSON_TEXT;
const JSON_TEXT = lastLinkOf(S.fromJsonString(S.Unknown).ast)?.to.annotations;

/**
 * `json`, the text a declaration writes with `codec`, which reads nothing but that: next to text in a
 * union, `"7"` is a text and not a date.
 */
function onlyItsOwnText(json: AST.AST, codec: AST.AST): AST.AST {
  const schema = S.make<PureSchema>(codec);
  const isItsOwn = S.makeFilter((text: unknown) => {
    const value = S.decodeUnknownResult(schema)(text);
    if (Result.isFailure(value)) return false;
    const again = S.encodeUnknownResult(schema)(value.success);
    return Result.isSuccess(again) && again.success === text;
  });
  return S.make<S.Top>(json).check(isItsOwn).ast;
}

type JsonForm = {
  readonly ast: AST.AST;
  /**
   * True when a JSON value that already is of the schema's type may decode to something else (it
   * has a transformation or a declaration somewhere). False: such a value is its own JSON form.
   */
  readonly transforms: boolean;
};

/**
 * The schema of `root` with JSON as its encoded side (see the rule on top of this file). With
 * `redact`, each Redacted value is written as `"<redacted>"` instead of the secret.
 */
function jsonFormOf(root: AST.AST, redact: boolean): JsonForm {
  /** What is derived already, each node once, so a recursive schema stays one; apart next to text. */
  const derived = { alone: new Map<AST.AST, AST.AST>(), besideText: new Map<AST.AST, AST.AST>() };
  const suspended = new Map<AST.AST, AST.AST>();
  let transforms = false;

  const toJson = (ast: AST.AST, besideText = false): AST.AST => {
    // Next to text a number or a bigint keeps no JSON form of its own.
    if (besideText && isNumeric(ast)) return ast;
    const known = besideText ? derived.besideText : derived.alone;
    let json = known.get(ast);
    if (!json) {
      json = derive(ast, besideText);
      known.set(ast, json);
    }
    return json;
  };
  const parts: Visit = (part, _path, property) =>
    property ? readingAbsent(part, toJson(part)) : toJson(part);

  const derive = (ast: AST.AST, besideText: boolean): AST.AST => {
    const link = lastLinkOf(ast);
    if (link) {
      transforms = true;
      // A secret on the decoded side only: the encoding could write it anywhere.
      if (redact && holdsRedacted(ast) && !holdsRedacted(link.to)) return sentRedacted(ast);
      return withLastLinkTo(inJsonTexts(ast), (to) => toJson(to));
    }
    if (isNumeric(ast)) {
      const json = S.toCodecJson(S.make(ast)).ast;
      transforms ||= !AST.isNumber(ast);
      // `S.Finite` and `S.Int` are JSON as they are.
      return AST.isNumber(ast) && json !== ast
        ? AST.decodeTo(optionalLike(ast, AST.any), ast, numberInJson)
        : json;
    }
    if (AST.isUnion(ast)) return deriveUnion(ast, besideText);
    if (AST.isDeclaration(ast)) return deriveDeclaration(ast, besideText);
    return mapParts(ast, '', parts, suspended);
  };

  const deriveUnion = (ast: AST.Union, besideText: boolean): AST.AST => {
    const beside = new Set(
      ast.types.filter(
        (type) => besideText || ast.types.some((other) => other !== type && mayBeText(other)),
      ),
    );
    // Read first by those that know their own text, or `S.String` would take it.
    const first = ast.types.filter((type) => beside.has(type) && isDeclaredText(type));
    const inOrder = first.length > 0 ? [...new Set([...first, ...ast.types])] : ast.types;
    const types = inOrder.map((type) => toJson(type, beside.has(type)));
    const union = types.some((type, index) => type !== ast.types[index])
      ? withChanges(ast, { types })
      : ast;
    const compound = ast.types.filter((type) => COMPOUND.has(jsonEndOf(type)._tag));
    return compound.length > 1 && compound.some(isReadLeniently) ? asWritten(union) : union;
  };

  const deriveDeclaration = (ast: AST.Declaration, besideText: boolean): AST.AST => {
    if (redact && isRedacted(ast)) {
      transforms = true;
      return sentRedacted(ast);
    }
    const id = effectIdOf(ast);
    // Its link writes what its type parameters encode to, which may be a secret in clear.
    const node =
      redact && holdsRedacted(ast) ? (mapParts(ast, '', parts, suspended) as AST.Declaration) : ast;
    const link = besideText && id === BYTES ? BYTES_AS_LIST : jsonLinkFor(node);
    // Without a link from its annotation the declaration's values are JSON already (`S.Json`).
    if (!link && jsonLinkOf(ast)) return ast;
    transforms = true;
    if (!link) return node;
    const from0_18 = link === BYTES_AS_LIST ? undefined : FROM_0_18.get(id);
    const json = toJson(link.to);
    const transformation = isRedacted(node)
      ? neverWritten(link)
      : (link.transformation as Transformation);
    const codecOf = (from: AST.AST) => AST.decodeTo(optionalLike(node, from), node, transformation);
    if (besideText && !holdsRedacted(node) && mayBeText(jsonEndOf(json))) {
      return codecOf(onlyItsOwnText(json, codecOf(json)));
    }
    if (!from0_18) return codecOf(json);
    const read = SchemaGetter.transformEffect((given: unknown, options: Reading) =>
      Effect.succeed(options[EXACTLY] ? given : from0_18(given)),
    );
    return codecOf(readingJson(AST.any, json, read));
  };

  /** `ast` with what each JSON text on the way to its encoded side holds in its JSON form. */
  const inJsonTexts = (ast: AST.AST): AST.AST => {
    const links = [...(ast.encoding ?? [])];
    const last = links.pop();
    if (!last) return ast;
    const inner = withLinks(ast, links);
    const json = isJsonText(last.to) ? toJson(inner) : inJsonTexts(inner);
    return json === inner
      ? ast
      : AST.decodeTo(last.to, json, last.transformation as Transformation);
  };

  const ast = toJson(root);
  return { ast, transforms };
}

type Transformation = SchemaTransformation.Transformation<unknown, unknown, unknown, unknown>;

/**
 * An `S.Redacted` value arrives in clear (a password in a request) and is never written:
 * `S.RedactedFromValue` is the explicit way to have the secret encoded.
 */
const neverWritten = (link: AST.Link): Transformation =>
  new SchemaTransformation.Transformation(
    (link.transformation as Transformation).decode,
    SchemaGetter.forbidden(() => 'a redacted value is never written'),
  );

/** The nodes `jsonEndOf` took a link of core's own off, without it. */
const withoutLink = new WeakMap<AST.AST, AST.AST>();

/** The node whose values are the JSON of `ast`, a schema derived by `jsonFormOf` or one as given. */
function jsonEndOf(ast: AST.AST): AST.AST {
  const last = lastLinkOf(ast);
  if (!last) return ast;
  const end = coreLinks.get(last.transformation) ?? last.to;
  if (end !== 'itself') return jsonEndOf(end);
  // The same node each time: that is how a walk of a recursive schema knows where it has been.
  let itself = withoutLink.get(ast);
  if (!itself) {
    itself = withLinks(ast, (ast.encoding ?? []).slice(0, -1));
    withoutLink.set(ast, itself);
  }
  return jsonEndOf(itself);
}

/** What JSON cannot hold in a node of the JSON side (see `jsonEndOf`); `undefined` when it can. */
function notJsonOf(ast: AST.AST): string | undefined {
  switch (ast._tag) {
    case 'Declaration':
      return jsonLinkOf(ast) ? undefined : declarationName(ast);
    case 'BigInt':
      return 'bigint';
    case 'Literal':
      return typeof ast.literal === 'bigint' ? 'bigint' : undefined;
    case 'Symbol':
    case 'UniqueSymbol':
      return 'symbol';
    default:
      return undefined;
  }
}

/** True for `S.Undefined` and `S.Void`: JSON has no such value, only a missing key. */
const mayOnlyBeUndefined = (ast: AST.AST): boolean => AST.isUndefined(ast) || AST.isVoid(ast);

/**
 * @internal Where the JSON form of `schema` holds something JSON cannot (a declaration without a
 * JSON codec, such as `S.instanceOf(...)`; a symbol), so a payload with a value there can never be
 * stored: the first such place (`path`, `''` the root, `[*]` any item) and what it is; `undefined`
 * when there is none. A Redacted value is left out: see `redactedIn`.
 */
export function unstorableIn(
  schema: S.Constraint,
): { readonly path: string; readonly what: string } | undefined {
  const suspended = new Map<AST.AST, AST.AST>();
  let found: { readonly path: string; readonly what: string } | undefined;
  const visit: Visit = (part, path) => {
    const end = jsonEndOf(part);
    const what = notJsonOf(end);
    if (what !== undefined) found ??= { path, what };
    // The type parameters of a declaration are not part of its JSON side.
    if (found === undefined && !AST.isDeclaration(end)) mapParts(end, path, visit, suspended);
    return part;
  };
  visit(jsonCodecOf(schema).ast, '');
  return found;
}

/* ─── Describing the JSON form ─── */

/**
 * `check` (of a string or a number) told to JSON Schema as it is. Effect leaves the pattern of
 * `S.isPattern` out and halves the lower bound of `S.isMinLength(5)` (five UTF-16 units may be three
 * characters), so a model would be told that what the check refuses is fine; and it spells out
 * the bounds of a safe integer.
 */
function toldAsItIs(check: AST.Check<unknown>): AST.Check<unknown> {
  if (check._tag === 'FilterGroup') {
    const [first, ...rest] = check.checks;
    return S.makeFilterGroup([toldAsItIs(first), ...rest.map(toldAsItIs)], check.annotations);
  }
  const { id, payload = {} } = (check.annotations?.representation ?? {}) as {
    id?: string;
    payload?: Record<string, unknown> | null;
  };
  const told = (keywords: Record<string, unknown>) =>
    check.annotate({ toJsonSchema: () => keywords });
  switch (id) {
    case 'effect/schema/isPattern':
      // JSON Schema patterns have no flags.
      return payload?.flags === '' ? told({ pattern: payload.source }) : check;
    case 'effect/schema/isInt':
      return told({ type: 'integer' });
    case 'effect/schema/isMinLength':
      return told({ minLength: payload?.minLength });
    case 'effect/schema/isBetweenLength':
      return told({ minLength: payload?.minimum, maxLength: payload?.maximum });
    default:
      return check;
  }
}

type Told = { readonly title?: string; readonly description?: string };

/**
 * What to tell about the JSON `end` of `ast` besides its own annotations: the title and the
 * description given to `ast` or its key, else what a text stands for (`a string that will be
 * decoded as a Date`).
 */
function toldAbout(ast: AST.AST, end: AST.AST): Told {
  const key = (ast.context?.annotations ?? {}) as Told;
  const title = key.title ?? AST.resolveTitle(ast);
  const expected = AST.isString(end)
    ? (end.annotations?.expected as string | undefined)
    : undefined;
  const description =
    key.description ?? AST.resolveDescription(ast) ?? AST.resolveDescription(end) ?? expected;
  return {
    ...(title !== undefined && title !== AST.resolveTitle(end) && { title }),
    ...(description !== undefined &&
      description !== AST.resolveDescription(end) && { description }),
  };
}

/**
 * @internal The JSON form of `schema` as a schema of its own, for `S.toJsonSchemaDocument`: what a
 * model is told to send. `decodeWire` accepts everything it allows, and a little more it does not
 * mention: `null` for an optional field, `"NaN"` for a number. Throws an `Error` naming the first
 * place JSON cannot hold (see `unstorableIn`).
 */
export function describedJson(schema: S.Constraint): S.Constraint {
  const unstorable = unstorableIn(schema);
  if (unstorable) {
    const { path, what } = unstorable;
    throw new Error(`${path === '' ? 'The root' : path} is ${what}, which has no JSON form`);
  }
  const suspended = new Map<AST.AST, AST.AST>();
  const described = new Map<AST.AST, AST.AST>();
  const describe = (ast: AST.AST): AST.AST => {
    let result = described.get(ast);
    if (!result) {
      result = describeNode(ast);
      described.set(ast, result);
    }
    return result;
  };
  const describeNode = (ast: AST.AST): AST.AST => {
    const end = jsonEndOf(ast);
    let node = mapParts(end, '', (part) => describe(part), suspended);
    if (AST.isUnknown(node)) {
      // Effect leaves out what `S.Unknown` is annotated with, but not `S.Any`.
      node = withChanges(AST.any, { annotations: node.annotations });
    } else if (AST.isNumber(node) || (AST.isString(node) && node.checks)) {
      const checks = (node.checks ?? []).map(toldAsItIs);
      // First, so that the annotations of the last check stay those of the number.
      const finite = AST.isNumber(node) ? [S.isFinite()] : [];
      node = withChanges(node, { checks: [...finite, ...checks] as never });
    } else if (AST.isUnion(node)) {
      // An undefined value is a missing key: the property is optional then, see below.
      const types = node.types.filter((type) => !mayOnlyBeUndefined(type));
      if (types.length < node.types.length) {
        const { annotations } = node;
        node = types.length === 1 ? (types[0] as AST.AST) : withChanges(node, { types });
        if (annotations) node = S.make<S.Top>(node).annotate(annotations).ast;
      }
    }
    const told = toldAbout(ast, end);
    if (Object.keys(told).length > 0) node = S.make<S.Top>(node).annotate(told).ast;
    const of = AST.isSuspend(end) ? jsonEndOf(end.thunk()) : end;
    const isOptional =
      AST.isOptional(end) || (AST.isUnion(of) ? of.types : [of]).some(mayOnlyBeUndefined);
    return withChanges(node, { context: new AST.Context(isOptional, false) });
  };
  return S.make(describe(jsonCodecOf(schema).ast));
}

/* ─── Codecs ─── */

type Parsed<A = unknown> = Result.Result<A, S.SchemaError>;
type Parse = (value: unknown, options?: AST.ParseOptions) => Parsed;

/** @internal The compiled JSON codec of a schema. */
export type JsonCodec = JsonForm & {
  /** JSON to a value of the schema's type. */
  readonly decode: Parse;
  /** A value of the schema's type to JSON, except for what the schema leaves open. */
  readonly encode: Parse;
  /** Checks a value of the schema's type (its unknown fields dropped). */
  readonly validate: Parse;
  /** True for a value of the schema's type without fields the schema does not know. */
  readonly isExact: (value: unknown) => boolean;
};

function compile(ast: AST.AST, redact: boolean): JsonCodec {
  const form = jsonFormOf(ast, redact);
  const codec = S.make<PureSchema>(form.ast);
  const validate = S.decodeUnknownResult(S.make<PureSchema>(AST.toType(ast)));
  return {
    ...form,
    decode: S.decodeUnknownResult(codec),
    encode: S.encodeUnknownResult(codec),
    validate,
    isExact: (value) => Result.isSuccess(validate(value, { onExcessProperty: 'error' })),
  };
}

const codecs = new WeakMap<AST.AST, JsonCodec>();
const wireCodecs = new WeakMap<AST.AST, JsonCodec>();

/** @internal The JSON codec of `schema`, compiled on first use. */
export function jsonCodecOf(schema: S.Constraint): JsonCodec {
  let codec = codecs.get(schema.ast);
  if (!codec) {
    codec = compile(schema.ast, false);
    codecs.set(schema.ast, codec);
  }
  return codec;
}

/**
 * @internal The codec `schema` is streamed with: each Redacted value it holds is written as
 * `"<redacted>"` instead of the secret, so a transient event may carry one. `jsonCodecOf(schema)`
 * when it holds none.
 */
export function wireCodecOf(schema: S.Constraint): JsonCodec {
  let codec = wireCodecs.get(schema.ast);
  if (!codec) {
    codec = redactedIn(schema) ? compile(schema.ast, true) : jsonCodecOf(schema);
    wireCodecs.set(schema.ast, codec);
  }
  return codec;
}

/**
 * @internal JSON decoded with `schema`. For a schema that does not transform, a value that is
 * exactly of its type is returned as it is (stored payloads are frozen, so sharing it is safe);
 * otherwise it is decoded into a new value. Decoding strips the fields the schema does not know,
 * e.g. one removed from the schema since the event was stored, so the value never carries more than
 * its type: a fold that keeps it can still be compacted (checkpoints encode strictly).
 * Deterministic: the same JSON always decodes to an equal value.
 */
export function decodeJson(
  schema: S.Constraint,
  json: unknown,
  options?: AST.ParseOptions,
): Result.Result<unknown, S.SchemaError> {
  const codec = jsonCodecOf(schema);
  if (codec.transforms || !codec.isExact(json)) return codec.decode(json, options);
  return Result.succeed(json);
}

/**
 * @internal What arrived from outside (a request body, a proxy's publish, a tool call or result):
 * JSON, whatever it looks like, so it is decoded. That settles string-to-string codecs
 * (`S.StringFromBase64`, `S.fromJsonString(S.String)`), where any string is both an encoded and a
 * decoded value: `"aGk="` is base64 for `"hi"`. Only a value that does not decode but already is of
 * the schema's type (a `Date` for `S.Date`, which no JSON can be) is taken as it is, without fields
 * the schema does not know. A failure is the decode's (`options`, e.g. `{ errors: 'all' }`, apply
 * to it).
 */
export function decodeWire(
  schema: S.Constraint,
  value: unknown,
  options?: AST.ParseOptions,
): Result.Result<unknown, S.SchemaError> {
  const codec = jsonCodecOf(schema);
  const decoded = codec.decode(value, options);
  return Result.isSuccess(decoded) ? decoded : Result.orElse(codec.validate(value), () => decoded);
}

/**
 * @internal A value handed over inside the process (a layer's config, a skill's input and what it
 * yields), decoded with `schema` itself: a transformation gets its encoded side, a `Date` stays one.
 * The value's JSON form is taken too (an ISO string for `S.Date`). A failure is the first decode's.
 */
export function decodeGiven<Schema extends S.Constraint>(
  schema: Schema,
  value: unknown,
): Result.Result<S.Schema.Type<Schema>, S.SchemaError> {
  type Given = Result.Result<S.Schema.Type<Schema>, S.SchemaError>;
  const decoded = S.decodeUnknownResult(S.make<PureSchema>(schema.ast))(value) as Given;
  if (Result.isSuccess(decoded)) return decoded;
  return Result.orElse(jsonCodecOf(schema).decode(value) as Given, () => decoded);
}
