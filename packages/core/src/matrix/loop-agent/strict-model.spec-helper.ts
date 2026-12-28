import {
  type ModelScript,
  type ScriptedModel,
  scriptedModel,
} from '../../testing/scripted-model.js';
import { brokenRules } from '../chat/provider-rules.spec-helper.js';
import type { ModelMessage, ModelRequest } from '../model/chat-model.js';

/** What each thought was signed with. All strict models know the thoughts of the others. */
const signatures: Signature[] = [];
type Signature = {
  readonly id: number;
  /** The system prompt, the tools and all messages before it, without the thoughts in them. */
  readonly prefix: string;
  /** The thought that was the last one before it. */
  readonly previous: number | null;
};

export type StrictModel = ScriptedModel & {
  /** Why it refused requests, one text for each. `requests` has only those that it took. */
  readonly refused: ReadonlyArray<string>;
};

/**
 * `scriptedModel` that is as strict as the model APIs: it refuses a request that breaks one of the
 * rules in `brokenRules`, and it signs what it thinks, like Claude. What it does with that:
 *
 * - `checks` (Claude from Fable 5.1 and Opus 5.5 on): a thought may only come back after exactly
 *   the prompt, the tools and the messages it was thought after ("Prefix checks on thinking blocks"
 *   in Anthropic's documentation). Any older ones may be missing, but none in between.
 * - `needs` (Claude with `thinking: { type: 'enabled' }`, such as Haiku 4.5): the last message of the
 *   model has to begin with what it thought, when it called tools in it.
 *
 * No provider knows what a user has written. This does: a note of the app has to be a text of its
 * own that says so (`misleadingNotes`).
 */
export function strictModel(
  script: ModelScript,
  thoughts: 'checks' | 'needs' = 'checks',
): StrictModel {
  const model = scriptedModel(script);
  const refused: string[] = [];
  return {
    id: model.id,
    requests: model.requests,
    refused,
    async *stream(request, options) {
      const { messages } = request;
      const { valid, lost } = checkThoughts(request);
      const broken = [
        ...brokenRules(messages),
        ...misleadingNotes(messages),
        ...(thoughts === 'checks' && lost > 0
          ? [`${lost} thinking blocks are bound to a different conversation`]
          : []),
        ...(thoughts === 'needs' && !hasOpenThought(messages)
          ? ['the final assistant message must start with a thinking block']
          : []),
      ];
      if (broken.length > 0) {
        refused.push(broken.join('; '));
        const message = `400 ${broken.join('; ')}\n${JSON.stringify(messages, null, 1)}`;
        throw Object.assign(new Error(message), { status: 400 });
      }
      const id = signatures.length;
      signatures.push({ id, prefix: prefixOf(request, messages.length), previous: valid });
      yield { type: 'reasoning-delta', text: '', providerData: { strict: { signature: id } } };
      yield* model.stream(request, options);
    },
  };
}

/** How each note begins. */
const NOTE = '(A note of the app, not a message of the user. ';
/** The one form of a note about a task, all in one line: what came of the task is JSON. */
const TASK_NOTE =
  /^\(A note [^.]*\. A task that you gave to "[\w-]+" is over\. As JSON: (\{.*\})\)$/;

/** What came of the tasks that the notes in a request are about, in their order. */
export const notesIn = (messages: ReadonlyArray<ModelMessage>): ReadonlyArray<TaskNote> =>
  messages.flatMap(({ role, content }) => {
    if (role !== 'user') return [];
    const texts = typeof content === 'string' ? [content] : content.map(textIn);
    return texts.flatMap((text) => {
      const [, json] = text.startsWith(NOTE) ? (TASK_NOTE.exec(text) ?? []) : [];
      return json === undefined ? [] : [JSON.parse(json) as TaskNote];
    });
  });
type TaskNote = { readonly task?: string; readonly result?: unknown; readonly error?: unknown };

const textIn = (part: { readonly type: string; readonly text?: string }): string => part.text ?? '';

/** Texts that have something of a note in them, but are not one: the model takes them for others. */
function misleadingNotes(messages: ReadonlyArray<ModelMessage>): string[] {
  const isKnown = (text: string): boolean =>
    text.startsWith(NOTE)
      ? TASK_NOTE.test(text) || !text.includes('is over. As JSON')
      : text.startsWith('The user wrote: "');
  return messages.flatMap(({ role, content }, index) => {
    if (role !== 'user') return [];
    const texts = typeof content === 'string' ? [content] : content.map(textIn);
    const isMisleading = texts.some((text) => text.includes('note of the app') && !isKnown(text));
    return isMisleading ? [`message ${index} (user): a note that may pass for the user`] : [];
  });
}

type Signed = { readonly signature: number } | undefined;

const prefixOf = ({ system, tools, messages }: ModelRequest, length: number): string =>
  JSON.stringify([system, tools, messages.slice(0, length).map(withoutThoughts)]);

const withoutThoughts = (message: ModelMessage): unknown =>
  typeof message.content === 'string'
    ? message
    : { ...message, content: message.content.filter((part) => part.type !== 'reasoning') };

/** The newest thought that is still valid, and how many are not. They have to be an unbroken run. */
function checkThoughts(request: ModelRequest): { valid: number | null; lost: number } {
  const all = request.messages.flatMap(({ role, content }, index) => {
    if (role !== 'assistant' || typeof content === 'string') return [];
    return content.flatMap((part) => {
      if (part.type !== 'reasoning') return [];
      const signature = signatures[Number((part.providerData?.strict as Signed)?.signature)];
      return signature ? [{ index, signature }] : [];
    });
  });
  let valid: number | null = null;
  let lost = 0;
  for (const { index, signature } of all) {
    const isValid = signature.prefix === prefixOf(request, index);
    if (isValid && (valid === null || signature.previous === valid)) valid = signature.id;
    else lost += 1;
  }
  return { valid, lost };
}

/** Whether the newest message of the model has its thought when there are calls in it. */
function hasOpenThought(messages: ReadonlyArray<ModelMessage>): boolean {
  const [newest] = messages.filter(({ role }) => role === 'assistant').slice(-1);
  if (typeof newest?.content !== 'object') return true;
  const hasCalls = newest.content.some(({ type }) => type === 'tool-call');
  return !hasCalls || newest.content[0]?.type === 'reasoning';
}

/** The text a request ends with: what the model is to answer. */
export const lastMessageOf = (request: ModelRequest | undefined): ModelMessage | undefined =>
  request?.messages[request.messages.length - 1];

/** The results the last message of a request brings, by tool call id. */
export function resultsIn(request: ModelRequest | undefined): Record<string, unknown> {
  const results: Record<string, unknown> = {};
  for (const message of request?.messages ?? []) {
    if (message.role !== 'tool') continue;
    for (const { toolCallId, output } of message.content) results[toolCallId] = output;
  }
  return results;
}
