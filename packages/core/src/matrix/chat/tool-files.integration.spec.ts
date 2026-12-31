// @vitest-environment node
/** What a page gets of the files that tools have shown the model: `toolFiles` of an endpoint. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { applyChatEvent } from './apply-chat-event.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatMessage, ChatToolPart } from './chat-message.js';
import { chatMessages } from './chat-messages.js';
import { Conversation } from './conversation.js';
import { ToolFinished } from './events.js';
import { userMessage } from './page-events.js';
import type { StoredChat } from './stored-chat.js';

const running: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.stop()));
});

const SECRET = 'connect postgres://admin:hunter2@10.0.0.7:5432/prod failed';
const PNG = 'iVBORw0KGgo=';
const shoot = Tool.of({ name: 'shoot', description: 'Takes a picture of a page' })
  .input(S.Struct({ isBroken: S.optional(S.Boolean) }))
  .output(S.Struct({ width: S.Number }))
  .define(({ input }) => {
    if (input.isBroken) throw new Error(SECRET);
    return Tool.result({
      output: { width: 800 },
      content: [
        { type: 'text', text: 'The page:' },
        { type: 'file', mediaType: 'image/png', data: PNG, filename: 'home.png' },
      ],
    });
  });
const told = [
  { type: 'text', text: 'The page:' },
  { type: 'file', mediaType: 'image/png', filename: 'home.png', size: 8 },
];
const inFull = [
  { type: 'text', text: 'The page:' },
  { type: 'file', mediaType: 'image/png', filename: 'home.png', data: PNG },
];

async function serve(options: ChatEndpointOptions = {}) {
  const calls = [{ toolName: 'shoot' }, { toolName: 'shoot', input: { isBroken: true } }];
  const model = scriptedModel([{ toolCalls: calls }, 'Nice.', 'Bye.']);
  const support = LoopAgent.of('support', { model, tools: [shoot] });
  const app = await (LoopAgent.network(support) as unknown as AgentNetwork).start();
  running.push(app);
  const chat = chatEndpoint(app, { reconnectWindow: Number.POSITIVE_INFINITY, ...options });
  const ask = (method: string, headers: Record<string, string> = {}, body?: unknown) =>
    chat.fetch(
      new Request('http://test/api/chat?chat=42', {
        method,
        headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
  return { app, model, ask };
}

/** The messages that a page makes of the events in a stream. */
const messagesOf = (stream: string): ReadonlyArray<ChatMessage> =>
  stream
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)))
    .reduce(applyChatEvent, []);
const callsIn = (messages: ReadonlyArray<ChatMessage>) =>
  messages
    .flatMap(({ parts }) => [...parts])
    .filter((part): part is ChatToolPart => part.type === 'tool-call');

/** What a page has of the calls: while it sends a message, when it comes back, and loaded. */
async function shownBy({ ask }: Awaited<ReturnType<typeof serve>>) {
  const live = await (await ask('POST', {}, userMessage('Look'))).text();
  const [first = ''] = live.match(/id: .+/) ?? [];
  const resumed = await (await ask('POST', { 'last-event-id': first.slice(4) })).text();
  const loaded = await (await ask('GET')).text();
  const texts = [live, resumed, loaded];
  const { messages } = JSON.parse(loaded) as StoredChat;
  return { texts, calls: [messagesOf(live), messagesOf(resumed), messages].map(callsIn) };
}

describe('a page', () => {
  test('is told which files a tool returned, and does not get them', async () => {
    const chat = await serve();
    const { texts, calls } = await shownBy(chat);

    for (const [shot] of calls) {
      expect(shot).toMatchObject({ state: 'done', output: { width: 800 } });
      expect(shot?.content).toEqual(told);
    }
    for (const text of texts) expect(text).not.toContain(PNG);
    // The model and the app have it.
    expect(JSON.stringify(chat.model.requests[1])).toContain(PNG);
    const { events } = await chat.app
      .history({ contextId: '42' })
      .context({ names: [ToolFinished.name] });
    expect(events.map(({ payload }) => payload)).toContainEqual(
      expect.objectContaining({ content: inFull }),
    );
  });

  test('gets them with `toolFiles`, and still no text of an error', async () => {
    const { texts, calls } = await shownBy(await serve({ toolFiles: true }));

    for (const [shot, failed] of calls) {
      expect(shot?.content).toEqual(inFull);
      expect(failed).toMatchObject({ state: 'failed' });
    }
    for (const text of texts) expect(text).not.toContain('hunter2');
  });
});

test('chatMessages has the files of tools when it is asked for them', async () => {
  const { app, ask } = await serve();
  await (await ask('POST', {}, userMessage('Look'))).text();
  const conversation = await app.fold(Conversation, { contextId: '42' });

  expect(callsIn(chatMessages(conversation))[0]?.content).toEqual(told);
  expect(callsIn(chatMessages(conversation, { toolFiles: true }))[0]?.content).toEqual(inFull);
});

test('what a page has of a call says what is in it', () => {
  const show = ({ content = [] }: ChatToolPart) =>
    content.map((part) => {
      if (part.type === 'text') {
        expectTypeOf(part.text).toEqualTypeOf<string>();
        return part.text;
      }
      expectTypeOf(part.size).toEqualTypeOf<number | undefined>();
      expectTypeOf(part.data).toEqualTypeOf<string | undefined>();
      return part.data ? `data:${part.mediaType};base64,${part.data}` : part.mediaType;
    });
  const call = { type: 'tool-call', messageId: 'm', toolCallId: 'c', toolName: 'shoot' } as const;

  expect(show({ ...call, input: {}, state: 'done' })).toEqual([]);
});
