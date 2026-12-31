import type { ModelMessage, ProviderData } from '../model/chat-model.js';

/**
 * What the model APIs refuse, as one checker for the specs: `brokenRules(messages)` names each
 * rule a request breaks. The strictest provider counts, so that a conversation can move between
 * them (`withFallback`). Sources, read in December 2026:
 *
 * - Anthropic Messages: "Handle tool calls" (a result for every `tool_use`, right after it, ids
 *   unique and `^[a-zA-Z0-9_-]+$`, `input` an object), "Errors" (no request may end with an
 *   assistant message from Claude 4.6 on), empty and blank texts, "Thinking with tool use"
 *   (thinking goes back signed).
 * - OpenAI Responses and Chat Completions: "Function calling" (an output for every call, `call_id`
 *   up to 64 characters), "Reasoning" (an item id is known only next to its reasoning item, and a
 *   reasoning item needs the item that follows it).
 * - Google Gemini `generateContent`: "Function calling" (the first content is the user's, as many
 *   function responses as calls, in the next content; a name begins with a letter or `_`), "Thought
 *   signatures" (go back unchanged).
 * - Bedrock Converse and others behind the AI SDK: user and assistant take turns.
 *
 * Not here is what the `ChatModel` of a provider sees to itself (half surrogate pairs), and what
 * depends on the requests before: thinking whose past has changed, see `strictModel`.
 */
export function brokenRules(messages: ReadonlyArray<ModelMessage>): string[] {
  const broken: string[] = [];
  const refuse = (index: number, rule: string): void => {
    broken.push(`message ${index} (${messages[index]?.role}): ${rule}`);
  };
  if (messages.length === 0) return ['a request needs a message'];
  const last = messages.length - 1;
  if (messages[0]?.role !== 'user') refuse(0, 'the first message is a user message');
  if (messages[last]?.role === 'assistant')
    refuse(last, 'no request ends with an assistant message');

  const callIds = new Set<string>();
  messages.forEach((message, index) => {
    const before = messages[index - 1];
    if (message.role !== 'tool' && message.role === before?.role) {
      refuse(index, 'two of a role in a row');
    }
    if (typeof message.content === 'string') {
      if (message.content.trim() === '') refuse(index, 'empty text');
      if (before?.role === 'assistant' && callsOf(before).length > 0) {
        refuse(index, 'an unanswered tool call before it');
      }
      return;
    }
    if (message.content.length === 0) refuse(index, 'empty message');
    for (const part of message.content) {
      if (part.type === 'text' && part.text.trim() === '') refuse(index, 'empty text');
      if (part.type === 'file' && !isInlineFile(part.data)) refuse(index, 'a file behind a URL');
      if (part.type === 'tool-call') {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(part.toolCallId)) refuse(index, 'a malformed call id');
        if (callIds.has(part.toolCallId)) refuse(index, 'a call id used twice');
        callIds.add(part.toolCallId);
        if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(part.toolName)) {
          refuse(index, 'a malformed tool name');
        }
        if ('providerCallId' in part) refuse(index, 'a field nobody knows');
        if (part.invalidInput === undefined && !isRecord(part.input)) {
          refuse(index, 'a tool input that is no object');
        }
      }
    }
    if (message.role === 'assistant') {
      const hasReasoning = message.content.some((part) => part.type === 'reasoning');
      if (message.content.every((part) => part.type === 'reasoning')) {
        refuse(index, 'reasoning without what it led to');
      }
      for (const part of message.content) {
        if (part.type === 'reasoning' && !part.providerData) refuse(index, 'unsigned reasoning');
        if (part.type !== 'reasoning' && !hasReasoning && hasItemId(part.providerData)) {
          refuse(index, 'an item id without its reasoning');
        }
      }
    }
    if (message.role === 'tool') {
      for (const { content } of message.content) {
        if (content?.length === 0) refuse(index, 'a result with nothing in it');
        for (const part of content ?? []) {
          if (part.type === 'text' && part.text.trim() === '') refuse(index, 'empty text');
          if (part.type === 'file' && !isInlineFile(part.data ?? '')) {
            refuse(index, 'a file of a tool that is not there');
          }
          if ('size' in part) refuse(index, 'a field nobody knows');
        }
      }
    }
    const open = before?.role === 'assistant' ? callsOf(before) : [];
    const answered = message.role === 'tool' ? message.content : [];
    if (message.role === 'tool' && open.length === 0) refuse(index, 'results nobody asked for');
    if (
      JSON.stringify(open.map(({ toolCallId, toolName }) => [toolCallId, toolName])) !==
      JSON.stringify(answered.map(({ toolCallId, toolName }) => [toolCallId, toolName]))
    ) {
      refuse(index, 'not one result for each call, in order');
    }
  });
  return broken;
}

const callsOf = ({ content }: ModelMessage) =>
  typeof content === 'string' ? [] : content.filter((part) => part.type === 'tool-call');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isInlineFile = (data: string): boolean =>
  data !== '' && (data.startsWith('data:') || !data.includes(':'));

const hasItemId = (data: ProviderData | undefined): boolean =>
  Object.values(data ?? {}).some((own) => isRecord(own) && 'itemId' in own);
