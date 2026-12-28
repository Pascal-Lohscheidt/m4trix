import { Result, Schema as S } from 'effect';
import { storedPayloadOf } from '../agent-network/stored-payload.js';
import type { ChatToolPart } from '../chat/chat-message.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import { toolOutputOf } from '../chat/typed-parts.js';
import { jsonCodecOf } from '../json-codec.js';
import type { ModelToolCall } from '../model/chat-model.js';
import { type AnyToolDefinition, Tool, type ToolSchema } from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import { INVALID_JSON } from './tool-results.js';

/** Added to the system prompt of an agent with an `output` schema. */
export const ANSWER_INSTRUCTION =
  `Give your final answer by calling the tool ${ANSWER_TOOL_NAME}, once and without other calls ` +
  'next to it. Do not write the answer as text.';

/** What the model is told when it wrote text instead, and before its last chance in a turn. */
export const ANSWER_REMINDER = `Now give your final answer by calling the tool ${ANSWER_TOOL_NAME}.`;

/** The model of a `LoopAgent` with an `output` schema gave no valid answer in three tries. */
export class LoopAgentOutputError extends Error {
  readonly _tag = 'LoopAgentOutputError' as const;
  readonly agentName: string;

  constructor(agentName: string, lastProblem: string) {
    super(`"${agentName}" gave no answer that fits its output schema. ${lastProblem}`);
    this.name = 'LoopAgentOutputError';
    this.agentName = agentName;
  }
}

/** The tool a model gives a typed answer with. Throws when `output` is no schema of an object. */
export function answerToolFor(agentName: string, output: S.Constraint): AnyToolDefinition {
  try {
    return Tool.of({ name: ANSWER_TOOL_NAME, description: 'Gives your final answer.' })
      .input(output)
      .output(S.Unknown)
      .define(({ input }) => input) as unknown as AnyToolDefinition;
  } catch (error) {
    throw new ToolDefinitionError(
      ANSWER_TOOL_NAME,
      `LoopAgent "${agentName}": output must be the schema of an object with a JSON form, such as ` +
        `S.Struct({ … }). ${(error as Error).message}`,
    );
  }
}

/** What the model answered with, in its JSON form, or what is wrong with it. */
export async function readAnswer(
  tool: AnyToolDefinition,
  { input, invalidInput }: ModelToolCall,
): Promise<{ readonly output: unknown } | { readonly problem: string }> {
  if (invalidInput !== undefined) return { problem: INVALID_JSON };
  const result = await tool.bind({ layers: {} as never }).executeForModel(input);
  if (!result.ok) return { problem: result.error.message };
  return { output: Result.getOrThrow(storedPayloadOf(tool.schema.input, result.output)) };
}

type TypedAgent<TOutput> = { readonly outputSchema: S.Schema<TOutput> | undefined };

/**
 * The typed answer in an `AssistantMessage` of `agent`, as a value of its `output` schema (a `Date`
 * where the schema has one, not its JSON). `undefined` when the message has none, because the turn
 * was cut short (see its `stopped`) or a hook answered. Throws for a stored answer that the schema
 * does not take any more.
 *
 * ```ts
 * const invoice = outputOf(support, message);
 * ```
 */
export function outputOf<TOutput>(
  agent: TypedAgent<TOutput>,
  message: { readonly output?: unknown },
): TOutput | undefined;
/**
 * The result of a tool call on a page (a `ChatToolPart`), typed, when it is a call of `tool` that is
 * done. `undefined` for a call of another tool, for one that failed, and for a stored result that the
 * tool would not return any more. For the input there is `inputOf`.
 */
export function outputOf<TOutput>(
  tool: { readonly schema: ToolSchema<unknown, TOutput> },
  part: Pick<ChatToolPart, 'toolName' | 'state' | 'background' | 'output'>,
): TOutput | undefined;
export function outputOf(
  by: TypedAgent<unknown> | { readonly schema: ToolSchema },
  given: { readonly output?: unknown },
): unknown {
  if ('schema' in by) return toolOutputOf(by, given as ChatToolPart);
  if (!by.outputSchema || given.output === undefined) return undefined;
  return Result.getOrThrow(jsonCodecOf(by.outputSchema).decode(given.output));
}
