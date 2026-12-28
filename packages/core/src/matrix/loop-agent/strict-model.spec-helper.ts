import {
  type ScriptedModel,
  type ScriptedTurn,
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
  /**
   * For each request, how many of the thoughts in it are of no use any more, because a word before
   * them has changed since: Claude answers without those ("Prefix checks on thinking blocks" in
   * Anthropic's documentation).
   */
  readonly lostThoughts: ReadonlyArray<number>;
};

/**
 * `scriptedModel` that is as strict as the model APIs: it refuses a request that breaks one of the
 * rules in `brokenRules`, and it signs what it thinks, like Claude.
 */
export function strictModel(turns: ReadonlyArray<ScriptedTurn>): StrictModel {
  const model = scriptedModel(turns);
  const lostThoughts: number[] = [];
  return {
    id: model.id,
    requests: model.requests,
    lostThoughts,
    async *stream(request, options) {
      const broken = brokenRules(request.messages);
      if (broken.length > 0) {
        const message = `400 ${broken.join('; ')}\n${JSON.stringify(request.messages, null, 1)}`;
        throw Object.assign(new Error(message), { status: 400 });
      }
      const { valid, lost } = checkThoughts(request);
      lostThoughts.push(lost);
      const id = signatures.length;
      const prefix = prefixOf(request, request.messages.length);
      signatures.push({ id, prefix, previous: valid });
      yield { type: 'reasoning-delta', text: '', providerData: { strict: { signature: id } } };
      yield* model.stream(request, options);
    },
  };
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
