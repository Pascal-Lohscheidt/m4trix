import { Result } from 'effect';
import { sentFormOf, toStoredJson } from '../agent-network/stored-payload.js';
import { NOT_APPROVED } from '../chat/model-messages.js';
import type { BoundTool, ToolSchema } from '../tool.js';
import { describeCause, type ToolModelResult } from '../tool-errors.js';
import type { LoopToolResult } from './options.js';

/** Results the model gets for calls that could not run, or did not end well. */
const failure = (output: string): LoopToolResult => ({ output, isError: true });

export const INVALID_JSON =
  'The input of this call is not valid JSON. Call the tool again with all of its input.';

export function noSuchTool(name: string, tools: ReadonlyArray<BoundTool>): LoopToolResult {
  const names = tools.map(({ schema }) => schema.name).join(', ');
  return failure(
    `There is no tool "${name}". ${names ? `Your tools are: ${names}.` : 'You have no tools.'}`,
  );
}

export const invalidJson = (): LoopToolResult => failure(INVALID_JSON);

export const refused = (reason: string): LoopToolResult =>
  failure(`This call was not run: ${reason}`);

/** For a sub-agent: nobody sees its question, so waiting for an answer would take for ever. */
export const nobodyToAsk = (toolName: string): LoopToolResult =>
  failure(
    `Tool "${toolName}" did not run: a person has to approve it, and nobody can be asked here. ` +
      'Go on without it, and say in your answer what is left to do.',
  );

/** For a call that nobody was asked about, because the user has written something else by then. */
export const neverAsked = (): LoopToolResult & { readonly refused: true } => ({
  ...failure(NOT_APPROVED),
  refused: true,
});

/** For a typed answer that the user is not sent, because of what came before it was. */
export const answeredTooLate = (): LoopToolResult =>
  refused('the user wrote again before it was sent. Read that, then give your final answer.');

/** For a task in the background, when a hook failed on what came of it. */
export const lostOutcome = (): LoopToolResult =>
  failure('It is over, but what came of it got lost, because of an error in the app.');

export const cutOff = (): LoopToolResult =>
  refused(
    'your answer reached the limit of output tokens, so its input may not be complete. Call the ' +
      'tool again with less in one answer.',
  );

/** What a tool returned, as the JSON that goes into the store and to the model: without secrets. */
export function resultOf(schema: ToolSchema, result: ToolModelResult<unknown>): LoopToolResult {
  if (!result.ok) return failure(result.error.message);
  const json = sentFormOf(schema.output, result.output);
  if (Result.isSuccess(json)) return { output: json.success ?? null };
  return failure(
    `Tool "${schema.name}" returned a result that is not JSON: ${describeCause(json.failure)}. ` +
      'This is a bug in the tool: other input will not help.',
  );
}

/** A result as a hook changed it. */
export const changedResult = ({ output, isError }: LoopToolResult): LoopToolResult => ({
  output: toStoredJson(output) ?? null,
  ...(isError ? { isError } : {}),
});
