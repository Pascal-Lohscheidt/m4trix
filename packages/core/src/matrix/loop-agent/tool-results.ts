import { Result } from 'effect';
import { sentFormOf, toStoredJson } from '../agent-network/stored-payload.js';
import { NOT_APPROVED } from '../chat/model-messages.js';
import type { ModelToolContent } from '../model/chat-model.js';
import type { BoundTool, ToolSchema } from '../tool.js';
import { describeCause, type ToolModelResult } from '../tool-errors.js';
import { modelContentOf } from '../tool-result.js';
import { formatIssueList } from '../validation-issue.js';
import type { LoopToolResult } from './options.js';

/** Results the model gets for calls that could not run, or did not end well. */
const failure = (output: string): CallOutcome => ({ output, isError: true });

export const INVALID_JSON =
  'The input of this call is not valid JSON. Call the tool again with all of its input.';

export const noSuchTool = (name: string, tools: ReadonlyArray<BoundTool>): CallOutcome =>
  failure(`There is no tool "${name}". ${namesOf(tools)}`);

const namesOf = (tools: ReadonlyArray<BoundTool>): string => {
  const names = tools.map(({ schema }) => schema.name).join(', ');
  return names ? `Your tools are: ${names}.` : 'You have no tools.';
};

const approvedInVain = (reason: string): CallOutcome =>
  failure(`This call was approved, but it was not run: ${reason}`);

/** For a call that was approved when the app still had the tool. */
export const toolIsGone = (name: string, tools: ReadonlyArray<BoundTool>): CallOutcome =>
  approvedInVain(`there is no tool "${name}" any more. ${namesOf(tools)}`);

/** For one that was approved when the tool took another input. */
export const toolHasChanged = (name: string): CallOutcome =>
  approvedInVain(
    `the tool "${name}" has changed since, and would not get the input that the user has seen. ` +
      'Call it again, and they are asked about that.',
  );

export const invalidJson = (): CallOutcome => failure(INVALID_JSON);

export const refused = (reason: string): CallOutcome => failure(`This call was not run: ${reason}`);

/** For a sub-agent: nobody sees its question, so waiting for an answer would take for ever. */
export const nobodyToAsk = (toolName: string): CallOutcome =>
  failure(
    `Tool "${toolName}" did not run: a person has to approve it, and nobody can be asked here. ` +
      'Go on without it, and say in your answer what is left to do.',
  );

/** For a call that nobody was asked about, because the user has written something else by then. */
export const neverAsked = (): CallOutcome & { readonly refused: true } => ({
  ...failure(NOT_APPROVED),
  refused: true,
});

/** For a typed answer that the user is not sent, because of what came before it was. */
export const answeredTooLate = (): CallOutcome =>
  refused('the user wrote again before it was sent. Read that, then give your final answer.');

/** For a task in the background, when a hook failed on what came of it. */
export const lostOutcome = (): CallOutcome =>
  failure('It is over, but what came of it got lost, because of an error in the app.');

/** For a call that was at work when its server died, of a tool that must not run again. */
export const nobodyKnows = (): CallOutcome & { readonly outcomeUnknown: true } => ({
  ...failure(
    'The server stopped while this call was at work, so nobody knows whether it took effect. Find ' +
      'that out before you call the tool again. If you cannot, say so.',
  ),
  outcomeUnknown: true,
});

export const cutOff = (): CallOutcome =>
  refused(
    'your answer reached the limit of output tokens, so its input may not be complete. Call the ' +
      'tool again with less in one answer.',
  );

/**
 * What came of a call, as it is stored. `errorName` is there when `output` is the text of an error in
 * the app, and not one that was written for the model: see `ToolFinished`.
 */
export type CallOutcome = Omit<LoopToolResult, 'content'> & {
  readonly content?: ModelToolContent;
  readonly errorName?: string;
};

/** What a tool returned, as the JSON that goes into the store and to the model: without secrets. */
export function resultOf(schema: ToolSchema, result: ToolModelResult<unknown>): CallOutcome {
  if (!result.ok) {
    const { message, errorName } = result.error;
    return { ...failure(message), ...(errorName !== undefined && { errorName }) };
  }
  const json = sentFormOf(schema.output, result.output);
  if (Result.isSuccess(json)) {
    const { content } = result;
    return { output: json.success ?? null, ...(content && { content }) };
  }
  const why = describeCause(json.failure);
  return {
    ...failure(
      `Tool "${schema.name}" returned a result that is not JSON: ${why}. ` +
        'This is a bug in the tool: other input will not help.',
    ),
    errorName: 'ToolOutputError',
  };
}

/** A result as a hook changed it. */
export function changedResult({ output, isError, content }: LoopToolResult): CallOutcome {
  const told = { output: toStoredJson(output) ?? null };
  if (isError) return { ...told, isError };
  const shown = modelContentOf(content);
  if (Result.isFailure(shown)) {
    throw new Error(
      `afterTool returned a result that is not valid:\n${formatIssueList(shown.failure)}`,
    );
  }
  return { ...told, ...(shown.success && { content: shown.success }) };
}
