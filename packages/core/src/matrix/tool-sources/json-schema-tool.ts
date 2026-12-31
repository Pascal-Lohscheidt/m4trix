import { JsonSchema, Schema as S, SchemaRepresentation } from 'effect';
import type { ToolApprovalContext, ToolExecutionContext } from '../tool.js';
import { describeCause, ToolDefinitionError } from '../tool-errors.js';
import type { ToolJsonSchema } from '../tool-formatters.js';
import type { ToolReturn } from '../tool-result.js';

type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What {@link Tool.fromJsonSchema} takes. */
export type JsonSchemaToolOptions<TOutput = unknown> = {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the input, `type: 'object'` at its root. */
  readonly parameters: Readonly<Record<string, unknown>>;
  /** Runs the tool. `input` is what the model sent, checked as {@link Tool.fromJsonSchema} says. */
  readonly execute: (
    ctx: ToolExecutionContext<Record<string, unknown>, object>,
  ) => ToolReturn<TOutput> | Promise<ToolReturn<TOutput>>;
  /** Whether a call runs only when someone says yes: see {@link Tool.needsApproval}. */
  readonly needsApproval?:
    | boolean
    | ((
        input: Record<string, unknown>,
        ctx: ToolApprovalContext<object>,
      ) => boolean | Promise<boolean>);
  /**
   * Whether a call runs again when its server died in the middle of it: see
   * {@link Tool.rerunAfterCrash}.
   */
  readonly rerunAfterCrash?: boolean;
};

/**
 * The tool as a model is told about it: `parameters` as they are, in a copy. Throws a
 * `ToolDefinitionError` when no provider could take them.
 */
export function givenJsonSchema(
  options: Pick<JsonSchemaToolOptions, 'name' | 'description' | 'parameters'>,
): ToolJsonSchema {
  const { name, description } = options;
  const refuse = (reason: string) => new ToolDefinitionError(name, `Tool "${name}": ${reason}`);
  let parameters: unknown;
  try {
    parameters = JSON.parse(JSON.stringify(options.parameters ?? null));
  } catch (error) {
    throw refuse(`its parameters are not JSON (${describeCause(error)})`);
  }
  const type = isRecord(parameters) ? parameters.type : undefined;
  if (type !== 'object') {
    throw refuse(
      'the root of its parameters must have the type "object", as LLM providers require; got ' +
        `${JSON.stringify(type) ?? 'none'}`,
    );
  }
  return { name, description, parameters: parameters as ToolJsonSchema['parameters'] };
}

/* ─── A check from a JSON Schema ─── */

/** Keywords Effect has no check for: with one of them it derives nothing at all. */
const NOT_CHECKED = [
  'not',
  'if',
  'then',
  'else',
  'contains',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedItems',
  'unevaluatedProperties',
  '$dynamicRef',
];

const isStructured = (value: unknown): boolean => typeof value === 'object' && value !== null;

/**
 * `schema` without what Effect cannot check. It must never refuse more than the schema does, so
 * `oneOf` becomes `anyOf`: once a rule is left out, several of its branches may match.
 */
function checkable(schema: JsonRecord): JsonRecord {
  const { oneOf, ...kept } = schema;
  for (const keyword of NOT_CHECKED) delete kept[keyword];
  if (isStructured(kept.const)) delete kept.const;
  if (Array.isArray(kept.enum) && kept.enum.some(isStructured)) delete kept.enum;
  if (oneOf === undefined) return kept;
  const allOf = Array.isArray(kept.allOf) ? kept.allOf : [];
  return { ...kept, allOf: [...allOf, { anyOf: oneOf }] };
}

const isOlderDraft = (schema: JsonRecord): boolean =>
  /draft-0[467]/.test(String(schema.$schema)) || 'definitions' in schema;

/** The Effect schema of a JSON Schema, or `otherwise` when Effect cannot derive one. */
function derive<Otherwise>(schema: JsonRecord, otherwise: Otherwise): S.Constraint | Otherwise {
  try {
    const document = isOlderDraft(schema)
      ? JsonSchema.fromSchemaDraft07(schema)
      : JsonSchema.fromSchemaDraft2020_12(schema);
    // A pattern may take forever on the right text, and a schema may come from anywhere.
    return SchemaRepresentation.fromJsonSchemaDocument(document, {
      patterns: 'ignore',
      onEnter: checkable,
    });
  } catch {
    return otherwise;
  }
}

/**
 * An Effect schema that checks what a JSON Schema of an object says, as far as Effect can
 * derive one. When it cannot for the whole, it checks the properties it can, one by one.
 */
export function inputSchemaOf(parameters: JsonRecord): S.Schema<JsonRecord> {
  const whole = derive(parameters, undefined);
  if (whole) return whole as S.Schema<JsonRecord>;
  const { $schema, $defs, definitions, required, additionalProperties } = parameters;
  const shared = JSON.parse(JSON.stringify({ type: 'object', $schema, $defs, definitions }));
  const properties = Object.entries(isRecord(parameters.properties) ? parameters.properties : {});
  const parts = {
    ...shared,
    ...(required === undefined ? {} : { required }),
    ...(additionalProperties === false ? { additionalProperties } : {}),
    properties: Object.fromEntries(
      properties.map(([name, property]) => {
        const alone = derive({ ...shared, properties: { [name]: property } }, undefined);
        return [name, alone ? property : {}];
      }),
    ),
  };
  return derive(parts, S.Record(S.String, S.Unknown)) as S.Schema<JsonRecord>;
}
