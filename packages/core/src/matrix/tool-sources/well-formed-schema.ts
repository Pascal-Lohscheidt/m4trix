import { isRecord } from './json-schema-tool.js';

type JsonRecord = Record<string, unknown>;
type Check = (value: unknown) => boolean;

/** Deeper schemas are left open: no tool needs more. */
const MAX_DEPTH = 32;

/** Keywords that hold a schema, a list of schemas, and schemas by name. */
const SCHEMA = new Set(
  (
    'items additionalProperties not if then else contains propertyNames unevaluatedItems ' +
    'unevaluatedProperties'
  ).split(' '),
);
const SCHEMA_LIST = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const SCHEMA_MAP = new Set(
  'properties patternProperties $defs definitions dependentSchemas'.split(' '),
);

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
const isType: Check = (value) => TYPES.includes(value as string);
const isText: Check = (value) => typeof value === 'string';
const isNumber: Check = (value) => typeof value === 'number';
const isCount: Check = (value) => Number.isInteger(value) && Number(value) >= 0;
const isListOf =
  (isItem: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(isItem) && new Set(value).size === value.length;
const isPattern: Check = (value) => {
  try {
    return isText(value) && Boolean(new RegExp(value as string));
  } catch {
    return false;
  }
};

/** What the value of the other keywords must be; one that is not listed may be anything. */
const CHECKS: ReadonlyMap<string, Check> = new Map<string, Check>([
  ['type', (value) => isType(value) || (isListOf(isType)(value) && (value as []).length > 0)],
  ['enum', (value) => Array.isArray(value) && value.length > 0],
  ['required', isListOf(isText)],
  ['dependentRequired', (value) => isRecord(value) && Object.values(value).every(isListOf(isText))],
  ['pattern', isPattern],
  ['uniqueItems', (value) => typeof value === 'boolean'],
  ['multipleOf', (value) => isNumber(value) && Number(value) > 0],
  ...'minimum maximum exclusiveMinimum exclusiveMaximum'
    .split(' ')
    .map((key): [string, Check] => [key, isNumber]),
  ...'Length Items Properties Contains'.split(' ').flatMap(
    (of): Array<[string, Check]> => [
      [`min${of}`, isCount],
      [`max${of}`, isCount],
    ],
  ),
  ...'title description format $schema $comment'
    .split(' ')
    .map((key): [string, Check] => [key, isText]),
  // They change what a `$ref` means, or are only for those that do.
  ...'$id id $anchor $dynamicRef $dynamicAnchor $recursiveRef $recursiveAnchor $vocabulary'
    .split(' ')
    .map((key): [string, Check] => [key, () => false]),
]);

/** What a reference such as `#/$defs/User` points at in `root`; `undefined` when it is nothing. */
export function resolveRef(root: JsonRecord, ref: unknown): JsonRecord | undefined {
  if (typeof ref !== 'string' || !/^#(\/|$)/.test(ref)) return undefined;
  let found: unknown = root;
  try {
    for (const part of ref.split('/').slice(1)) {
      const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
      const own = Object.getOwnPropertyDescriptor(found, key);
      found = own?.value;
    }
  } catch {
    return undefined;
  }
  return isRecord(found) ? found : undefined;
}

/**
 * `schema` without what is not JSON Schema: a type that does not exist, `required: true`, a
 * reference to nowhere or to another server. A provider refuses the whole request for any of
 * those, so the mistake of one server would stop the agent.
 */
export function wellFormed(schema: unknown): JsonRecord {
  const referring: Array<JsonRecord> = [];
  const visit = (node: unknown, depth: number): unknown => {
    if (typeof node === 'boolean') return node;
    if (!isRecord(node) || depth > MAX_DEPTH) return {};
    const visitAll = (list: ReadonlyArray<unknown>) => list.map((item) => visit(item, depth + 1));
    const kept: Array<[string, unknown]> = [];
    for (const [key, value] of Object.entries(node)) {
      const isTuple = key === 'items' && Array.isArray(value); // as older drafts wrote it
      if (SCHEMA_LIST.has(key) || isTuple) {
        if (!Array.isArray(value) || value.length === 0) continue;
        kept.push([isTuple ? 'prefixItems' : key, visitAll(value)]);
      } else if (SCHEMA.has(key)) {
        kept.push([key, visit(value, depth + 1)]);
      } else if (SCHEMA_MAP.has(key)) {
        if (!isRecord(value)) continue;
        const schemas = visitAll(Object.values(value));
        const entries = Object.keys(value).map((name, index) => [name, schemas[index]]);
        kept.push([key, Object.fromEntries(entries)]);
      } else if (CHECKS.get(key)?.(value) ?? true) {
        kept.push([key, value]);
      }
    }
    const result = Object.fromEntries(kept);
    if ('$ref' in result) referring.push(result);
    return result;
  };
  const root = visit(isRecord(schema) ? schema : {}, 0) as JsonRecord;
  for (const node of referring) {
    if (!resolveRef(root, node.$ref)) delete node.$ref;
  }
  return root;
}

const NOT_AT_THE_ROOT = ['anyOf', 'oneOf', 'allOf', 'not', 'enum', 'const', '$ref'];

/**
 * A {@link wellFormed} schema with one plain object at its root, as providers want it: they refuse
 * `anyOf` and the like there. The properties of all alternatives become optional ones; which of
 * them go together is for the server to say.
 */
export function withPlainRoot(schema: JsonRecord): JsonRecord {
  if (!NOT_AT_THE_ROOT.some((keyword) => keyword in schema)) return schema;
  const properties = new Map<string, unknown>();
  const required = new Set<string>();
  const seen = new Set<unknown>();
  const listOf = (part: JsonRecord, key: string) => (part[key] ?? []) as ReadonlyArray<unknown>;
  const add = (part: unknown, isAlways: boolean): void => {
    if (!isRecord(part) || seen.has(part)) return;
    seen.add(part);
    for (const [name, property] of Object.entries(part.properties ?? {})) {
      if (!properties.has(name)) properties.set(name, property);
    }
    if (isAlways) for (const name of listOf(part, 'required')) required.add(String(name));
    add(resolveRef(schema, part.$ref), isAlways);
    for (const item of listOf(part, 'allOf')) add(item, isAlways);
    for (const item of listOf(part, 'anyOf')) add(item, false);
    for (const item of listOf(part, 'oneOf')) add(item, false);
  };
  add(schema, true);
  return {
    ...Object.fromEntries(Object.entries(schema).filter(([key]) => !NOT_AT_THE_ROOT.includes(key))),
    properties: Object.fromEntries(properties),
    ...(required.size > 0 ? { required: [...required] } : {}),
  };
}
