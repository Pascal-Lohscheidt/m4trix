import { Schema as S } from 'effect';
import { oneLine } from '../text.js';
import type { AnyToolDefinition } from '../tool.js';
import { deriveToolJsonSchema } from '../tool-formatters.js';
import { isRecord } from './json-schema-tool.js';
import { mcpOutputSchemaOf } from './mcp-tools.js';
import { resolveRef, wellFormed } from './well-formed-schema.js';

type JsonRecord = Record<string, unknown>;

/** Types nested deeper than this are `unknown`. */
const MAX_DEPTH = 8;
/** So are types that others lead to over more steps than this: they would fill the stack. */
const MAX_LEVEL = 200;
/** A tool with a longer signature gets one without types. */
const MAX_SIGNATURE_CHARS = 10_000;
const MAX_LITERAL_CHARS = 200;
const MAX_LITERALS_CHARS = 2_000;
const MAX_TOOL_COMMENT_CHARS = 2_000;
const MAX_PROPERTY_COMMENT_CHARS = 500;
const MAX_LINE_CHARS = 100;

const ANY_OBJECT = 'Record<string, unknown>';

/** A text in a comment that it cannot end. */
const commentOf = (text: unknown, max: number): string | undefined => {
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  return `/** ${oneLine(text, max).replace(/\*\//g, '*\\/')} */`;
};

/** A name as the key of an object type. */
const keyOf = (name: string): string =>
  /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);

const union = (types: ReadonlyArray<string>): string => {
  const all = [...new Set(types)];
  return all.includes('unknown') ? 'unknown' : all.join(' | ');
};

const arrayOf = (type: string): string =>
  /^[\w$]+(\[\])*$/.test(type) ? `${type}[]` : `Array<${type}>`;

const plainTypeOf = (value: unknown): string => (value === null ? 'null' : typeof value);

/** The values of an `enum` as a type; only what they are when they take too much space. */
const literalsOf = (values: ReadonlyArray<unknown>): string => {
  const literals = union(
    values.map((value) => {
      const isShort = typeof value !== 'object' || value === null;
      const text = isShort ? JSON.stringify(value) : 'unknown';
      return text.length <= MAX_LITERAL_CHARS ? text : plainTypeOf(value);
    }),
  );
  return literals.length <= MAX_LITERALS_CHARS ? literals : union(values.map(plainTypeOf));
};

/* ─── Types from JSON Schemas ─── */

/** The types that have a name, over all tools. */
class NamedTypes {
  /** The names there are, each with the last number that was put after it to make another one. */
  readonly #taken = new Map(['Promise', 'Record', 'Array'].map((name) => [name, 1]));
  /** What `#taken` had before each change since the last attempt began. */
  #before: Array<readonly [name: string, count: number | undefined]> = [];
  readonly declarations: Array<string> = [];

  #take(name: string, count: number): void {
    this.#before.push([name, this.#taken.get(name)]);
    this.#taken.set(name, count);
  }

  /** A free name after the last part of a reference. */
  nameFor(ref: string, root: string): string {
    const last = decodeURIComponent(ref.split('/').slice(1).pop() ?? root);
    const words = last.match(/[A-Za-z0-9]+/g) ?? [];
    const joined = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
    const base = (/^[A-Z]/.test(joined) ? joined : `Type${joined}`).slice(0, 60);
    let name = base;
    let count = this.#taken.get(base);
    if (count !== undefined) {
      while (this.#taken.has(name)) name = `${base}${++count}`;
      this.#take(base, count);
    }
    this.#take(name, 1);
    return name;
  }

  /** What `render` gives; nothing it has named stays when it gives `undefined`. */
  attempt(render: () => string | undefined): string | undefined {
    this.#before = [];
    const { length } = this.declarations;
    const result = render();
    if (result === undefined) {
      this.declarations.length = length;
      for (const [name, count] of this.#before.reverse()) {
        if (count === undefined) this.#taken.delete(name);
        else this.#taken.set(name, count);
      }
    }
    return result;
  }
}

type Place = {
  readonly depth: number;
  /** How many types lead here, those that are referred to included. */
  readonly level: number;
  readonly indent: string;
  /** References with no object or array around since: a type may not refer to itself there. */
  readonly open: ReadonlyArray<string>;
};

/** Writes the types of one document: a well-formed JSON Schema that references are resolved in. */
class TypeWriter {
  readonly #named = new Map<string, string>();

  constructor(
    readonly document: JsonRecord,
    readonly documentName: string,
    readonly types: NamedTypes,
  ) {}

  typeOf(schema: unknown, from: Place): string {
    if (!isRecord(schema)) return schema === false ? 'never' : 'unknown';
    const place = { ...from, level: from.level + 1 };
    if (place.depth > MAX_DEPTH || place.level > MAX_LEVEL) return 'unknown';
    if (typeof schema.$ref === 'string') return this.#referred(schema.$ref, place);

    const own = this.#own(schema, place);
    const parts = [{ type: own.type, isUnion: own.isUnion }];
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      const branches = (schema[keyword] ?? []) as ReadonlyArray<unknown>;
      const types = branches.map((branch) => this.typeOf(branch, place));
      if (keyword === 'allOf') {
        parts.push(...types.map((type) => ({ type, isUnion: !type.startsWith('{') })));
      } else if (types.length > 0) {
        parts.push({ type: union(types), isUnion: new Set(types).size > 1 });
      }
    }
    const said = parts.filter(({ type }) => type !== 'unknown');
    const telling = said.length > 1 ? said.filter(({ type }) => type !== ANY_OBJECT) : said;
    const [first = { type: said.length > 0 ? ANY_OBJECT : 'unknown' }, ...others] = telling;
    if (others.length === 0) return first.type;
    const texts = telling.map(({ type, isUnion }) => (isUnion ? `(${type})` : type));
    return [...new Set(texts)].join(' & ');
  }

  /** The name of the type that `ref` refers to. */
  #referred(ref: string, place: Place): string {
    if (place.open.includes(ref)) return 'unknown';
    let name = this.#named.get(ref);
    if (name === undefined) {
      name = this.types.nameFor(ref, this.documentName);
      this.#named.set(ref, name);
      const target = resolveRef(this.document, ref);
      const open = [...place.open, ref];
      const type = this.typeOf(target, { depth: 0, level: place.level, indent: '', open });
      this.types.declarations.push(`type ${name} = ${type};`);
    }
    return name;
  }

  /** What a schema says besides `allOf`, `anyOf` and `oneOf`. */
  #own(schema: JsonRecord, place: Place): { type: string; isUnion: boolean } {
    const values = 'const' in schema ? [schema.const] : schema.enum;
    if (Array.isArray(values)) {
      const type = literalsOf(values);
      if (type !== 'unknown') return { type, isUnion: values.length > 1 };
    }
    const isObject = ['properties', 'additionalProperties', 'patternProperties'];
    const implied = isObject.some((key) => key in schema)
      ? ['object']
      : ['items', 'prefixItems'].some((key) => key in schema)
        ? ['array']
        : [];
    const names = schema.type === undefined ? implied : [schema.type].flat();
    const inside = { ...place, depth: place.depth + 1, open: [] };
    const types = names.map((name) => {
      if (name === 'object') return this.#object(schema, inside);
      if (name === 'array') return this.#array(schema, inside);
      return name === 'integer' ? 'number' : String(name);
    });
    return { type: types.length === 0 ? 'unknown' : union(types), isUnion: types.length > 1 };
  }

  #array({ prefixItems, items }: JsonRecord, inside: Place): string {
    const rest = arrayOf(this.typeOf(items, inside));
    if (!Array.isArray(prefixItems)) return rest;
    const first = prefixItems.map((item) => this.typeOf(item, inside));
    return `[${[...first, ...(items === false ? [] : [`...${rest}`])].join(', ')}]`;
  }

  #object(schema: JsonRecord, place: Place): string {
    const { additionalProperties: more, patternProperties } = schema;
    const properties = Object.entries((schema.properties ?? {}) as JsonRecord);
    if (properties.length === 0) {
      const others = [
        ...Object.values((patternProperties ?? {}) as JsonRecord),
        ...(more === undefined || more === false ? [] : [more]),
      ];
      if (others.length === 0) return more === false ? '{}' : ANY_OBJECT;
      const type = union(others.map((other) => this.typeOf(other, place)));
      return type === 'unknown' ? ANY_OBJECT : `{ [key: string]: ${type} }`;
    }
    const required = new Set(schema.required as ReadonlyArray<string> | undefined);
    const indent = `${place.indent}  `;
    const lines = properties.map(([name, property]) => {
      const type = this.typeOf(property, { ...place, indent });
      const { description } = isRecord(property) ? property : {};
      return {
        comment: commentOf(description, MAX_PROPERTY_COMMENT_CHARS),
        text: `${keyOf(name)}${required.has(name) ? '' : '?'}: ${type}`,
      };
    });
    if (isRecord(more)) lines.push({ comment: undefined, text: '[key: string]: unknown' });
    const line = `{ ${lines.map(({ text }) => text).join('; ')} }`;
    const isShort = line.length <= MAX_LINE_CHARS && !line.includes('\n');
    if (isShort && lines.every(({ comment }) => comment === undefined)) return line;
    const all = lines.flatMap(({ comment, text }) => [...(comment ? [comment] : []), `${text};`]);
    return `{\n${all.map((text) => indent + text).join('\n')}\n${place.indent}}`;
  }
}

/* ─── Signatures ─── */

/** The JSON Schema of a tool's output, and the document that its references are resolved in. */
function outputOf(tool: AnyToolDefinition): { document: JsonRecord; schema: unknown } {
  const given = mcpOutputSchemaOf(tool);
  if (given) {
    const document = wellFormed(given);
    return { document, schema: document };
  }
  try {
    const wrapped = S.Struct({ output: tool.schema.output });
    const document = deriveToolJsonSchema(tool.schema.name, '', wrapped).parameters;
    return { document, schema: document.properties?.output };
  } catch {
    return { document: {}, schema: true }; // no JSON form
  }
}

function signatureOf(tool: AnyToolDefinition, types: NamedTypes): string {
  const { name, description, parameters } = tool.toJsonSchema();
  const document = wellFormed(parameters);
  const isRequired = Array.isArray(document.required) && document.required.length > 0;
  const comment = commentOf(description, MAX_TOOL_COMMENT_CHARS);
  const withTypes = types.attempt(() => {
    const before = types.declarations.length;
    const place: Place = { depth: 0, level: 0, indent: '  ', open: [] };
    const input = new TypeWriter(document, 'Input', types).typeOf(document, place);
    const output = outputOf(tool);
    const result = new TypeWriter(output.document, 'Output', types).typeOf(output.schema, place);
    const isNone = input === '{}' || input === ANY_OBJECT;
    const text = `(${isNone ? '' : `input${isRequired ? '' : '?'}: ${input}`}): Promise<${result}>;`;
    const all = [text, ...types.declarations.slice(before)];
    return all.join('\n').length <= MAX_SIGNATURE_CHARS ? text : undefined;
  });
  const signature = withTypes ?? `(input?: ${ANY_OBJECT}): Promise<unknown>;`;
  return `${comment ? `  ${comment}\n` : ''}  ${keyOf(name)}${signature}`;
}

/**
 * `tools` as a TypeScript declaration of an object with a function for each, from their JSON
 * Schemas. Whatever a name or a description holds stays a name or a comment.
 */
export function signaturesOf(tools: ReadonlyArray<AnyToolDefinition>): string {
  const types = new NamedTypes();
  const signatures = tools.map((tool) => signatureOf(tool, types));
  return [...types.declarations, 'declare const tools: {', ...signatures, '};'].join('\n');
}
