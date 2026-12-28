/**
 * The ids of the conversations of child runs. One that is begun without a `contextId` gets a
 * conversation that belongs to the one it was begun in, and its id says so:
 * `<chat>/m4trix:child/<tool call>/<uuid>`. That is how a page finds the call that a sub-agent works
 * for, and a store what to delete with a chat.
 *
 * No imports: this goes into browser bundles too.
 */
const MARK = '/m4trix:child/';

/** Stores have the ids of conversations in an index, and what fits into one is limited. */
const LONGEST_CALL_ID = 200;

/**
 * What the ids of the conversations begin with that belong to `contextId`: those of its child runs,
 * and of theirs. For a store of your own: `deleteContext` deletes them too.
 */
export const childContextPrefix = (contextId: string): string => `${contextId}${MARK}`;

/** @internal Whether the conversation belongs to another one. */
export const isChildContext = (contextId: string): boolean => contextId.includes(MARK);

/**
 * @internal A new conversation for a run that is begun in `contextId`, by a tool call or without
 * one. It belongs to the one at the top, so ids do not get longer with each level. A call with an id
 * that is too long is left out: a page does not show the run in it then.
 */
export function newChildContext(contextId: string, toolCallId?: string): string {
  const [top = ''] = contextId.split(MARK, 1);
  const isKept = toolCallId !== undefined && toolCallId.length <= LONGEST_CALL_ID;
  const call = isKept ? `${toolCallId}/` : '';
  return `${childContextPrefix(top)}${call}${crypto.randomUUID()}`;
}

/** @internal The tool call that began the run which the conversation was made for. */
export function toolCallOfContext(contextId: string): string | undefined {
  const at = contextId.indexOf(MARK);
  const end = contextId.lastIndexOf('/');
  const start = at + MARK.length;
  return at < 0 || end < start ? undefined : contextId.slice(start, end);
}
