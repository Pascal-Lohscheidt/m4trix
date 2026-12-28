import { Result } from 'effect';
import { decodeWire } from '../json-codec.js';
import type { ToolSchema } from '../tool.js';
import type { ChatToolPart } from './chat-message.js';

/**
 * The input of a tool call on a page, typed, when it is a call of `tool`: what runs, or what the
 * user is asked to approve. `undefined` for a call of another tool, and for an input the tool does
 * not take. For the result there is `outputOf`.
 *
 * ```ts
 * const input = inputOf(refund, part);
 * if (input) return <Refund amount={input.amount} state={part.state} />;
 * ```
 */
export function inputOf<TInput>(
  tool: { readonly schema: ToolSchema<TInput, unknown> },
  part: Pick<ChatToolPart, 'toolName' | 'input'>,
): TInput | undefined {
  const { name, input } = tool.schema;
  if (part.toolName !== name) return undefined;
  const decoded = decodeWire(input, part.input);
  return Result.isSuccess(decoded) ? (decoded.success as TInput) : undefined;
}

/** The result of a tool call on a page, typed (see `outputOf`). */
export function toolOutputOf<TOutput>(
  tool: { readonly schema: ToolSchema<unknown, TOutput> },
  part: Pick<ChatToolPart, 'toolName' | 'state' | 'background' | 'output'>,
): TOutput | undefined {
  const { name, output } = tool.schema;
  const { toolName, state, background = 'done' } = part;
  // The output of a call that failed says why: for some tools that would pass for a result.
  if (toolName !== name || state !== 'done' || background !== 'done') return undefined;
  const decoded = decodeWire(output, part.output);
  return Result.isSuccess(decoded) ? (decoded.success as TOutput) : undefined;
}
