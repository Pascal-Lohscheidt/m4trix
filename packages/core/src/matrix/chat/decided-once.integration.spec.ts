// @vitest-environment node
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatMessage, ChatToolPart } from './chat-message.js';
import { type Chat, type ChatStatus, createChat } from './create-chat.js';
import { ApprovalDecided, UserMessage } from './events.js';
import { followRun } from './follow-run.js';
import { approvalDecided, type ChatStartEvent, userMessage } from './page-events.js';
import { callsIn } from './sending.js';
import type { StoredChat } from './stored-chat.js';
import { gate, refunds } from './support-chat.spec-helper.js';

const apps: RunningNetwork[] = [];
const pages: Chat[] = [];
afterEach(async () => {
  for (const page of pages.splice(0)) page.close();
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** An agent whose tool needs an approval, and works until `finish()`. */
async function shop(
  script: ModelScript,
  options: ChatEndpointOptions = {},
  store = createInMemoryNetworkStore(),
) {
  const { opened, open: finish } = gate();
  const refunded: number[] = [];
  const stopped = vi.fn();
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval()
    .define(async ({ input, signal }) => {
      signal.addEventListener('abort', stopped);
      refunded.push(input.amount);
      await opened;
      return `${input.amount} refunded`;
    });
  const agent = LoopAgent.of('support', { model: scriptedModel(script), tools: [refund] });
  const app = await LoopAgent.network(agent, { store }).start();
  apps.push(app);
  const endpoint = chatEndpoint(app, options);
  const server = (url: string, init: RequestInit) =>
    endpoint.fetch(new Request(new URL(url, 'http://test'), init));

  const url = '/api/chat?chat=42';
  /** What comes of an event, as it comes. */
  const send = (event: ChatStartEvent) => {
    const names: string[] = [];
    const runs = new Set<string>();
    const read = async (): Promise<void> => {
      for await (const { name, meta } of followRun(url, { start: event, fetch: server })) {
        if (!name.endsWith('-delta')) names.push(name);
        runs.add(meta.runId);
      }
    };
    return { names, runs, done: read() };
  };
  const load = async () => (await (await server(url, {})).json()) as StoredChat;
  const callIn = async () => callOf((await load()).messages) as ChatToolPart;
  /** The chat up to the question. */
  const ask = async () => {
    await send(userMessage('Refund me')).done;
    return (await callIn()).toolCallId;
  };
  /** A tab that shows the chat. */
  const openTab = async (follow = false) => {
    const chat = createChat({ url, fetch: server, follow });
    pages.push(chat);
    const call = (): Partial<ChatToolPart> => callOf(chat.getSnapshot().messages) ?? {};
    /** What it showed of the call, one after the other. */
    const showed: Array<string | undefined> = [];
    chat.subscribe(() => {
      const { state } = call();
      if (state !== showed.at(-1)) showed.push(state);
    });
    const untilIs = (status: ChatStatus) =>
      vi.waitFor(() => expect(chat.getSnapshot().status).toBe(status));
    await vi.waitFor(() => expect(chat.getSnapshot().status).not.toBe('loading'));
    return { chat, call, showed, untilIs };
  };
  return { store, app, refunded, stopped, finish, send, load, callIn, ask, openTab };
}

const callOf = (messages: ReadonlyArray<ChatMessage>): ChatToolPart | undefined =>
  callsIn(messages).at(0);

const textsIn = (messages: ReadonlyArray<ChatMessage>): string[] =>
  messages.flatMap(({ parts }) =>
    parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
  );

const wholeRun = [
  'chat.approval-decided',
  'chat.tool-started',
  'chat.tool-finished',
  'chat.assistant-message',
  'm4trix:run.completed',
];

describe('a second decision about the same call', () => {
  test.each([
    { whenBusy: 'interrupt', approved: true },
    { whenBusy: 'interrupt', approved: false },
    { whenBusy: 'queue', approved: false },
    { whenBusy: 'steer', approved: false },
    { whenBusy: 'reject', approved: false },
    { whenBusy: 'parallel', approved: false },
  ] as const)('gets the run of the first one ($whenBusy, $approved)', async (second) => {
    const { whenBusy, approved } = second;
    const shopping = await shop([{ toolCalls: [refunds(10)] }, 'Done.'], { whenBusy });
    const { ask, send, finish, refunded, stopped, callIn } = shopping;
    const toolCallId = await ask();

    const first = send(approvalDecided(toolCallId, true));
    await vi.waitFor(() => expect(refunded).toEqual([10]));
    const again = send(approvalDecided(toolCallId, approved, 'Too much'));
    await vi.waitFor(() => expect(again.names).toEqual(wholeRun.slice(0, 2)));
    expect(stopped).not.toHaveBeenCalled();
    finish();
    await Promise.all([first.done, again.done]);
    const late = send(approvalDecided(toolCallId, approved));
    await late.done;

    for (const run of [first, again, late]) {
      expect(run.names).toEqual(wholeRun);
      expect(run.runs).toEqual(first.runs);
    }
    expect(refunded).toEqual([10]);
    expect(await callIn()).toMatchObject({ state: 'done', approved: true });
  });

  test('gets it also when the first one was a no', async () => {
    const { ask, send, refunded, callIn } = await shop([{ toolCalls: [refunds(10)] }, 'Fine.']);
    const toolCallId = await ask();
    const first = send(approvalDecided(toolCallId, false, 'Too much'));
    const again = send(approvalDecided(toolCallId, true));
    await Promise.all([first.done, again.done]);

    expect(again).toMatchObject({ names: first.names, runs: first.runs });
    expect(first.names).toContain('chat.assistant-message');
    expect(refunded).toEqual([]);
    expect(await callIn()).toMatchObject({ state: 'refused', reason: 'Too much' });
  });

  test('gets it wherever the first one came from, with the same key', async () => {
    const { app, ask, send, refunded, finish } = await shop([
      { toolCalls: [refunds(10)] },
      'Done.',
    ]);
    const toolCallId = await ask();
    // A button in a mail, say.
    const idempotencyKey = `approval:${toolCallId}`;
    const run = await app.start(ApprovalDecided.make({ toolCallId, approved: true }), {
      contextId: '42',
      idempotencyKey,
    });
    finish();
    const again = send(approvalDecided(toolCallId, false));
    await again.done;
    expect([...again.runs]).toEqual([run.runId]);
    expect(refunded).toEqual([10]);
  });

  test('is one of its own for a key of the endpoint that says so', async () => {
    const calls = [refunds(10), refunds(20)];
    const { ask, send, refunded } = await shop([{ toolCalls: calls }, 'Done.'], {
      idempotencyKey: ({ name, payload }) => {
        expectTypeOf(name).toEqualTypeOf<'chat.user-message' | 'chat.approval-decided'>();
        return 'toolCallId' in payload && payload.reason ? `because ${payload.reason}` : undefined;
      },
    });
    const toolCallId = await ask();
    const decisions = [
      approvalDecided(toolCallId, true),
      approvalDecided(toolCallId, false, 'I say so'),
      approvalDecided(toolCallId, false),
    ];
    const runs = decisions.map(send);
    await Promise.all(runs.map(({ done }) => done));
    const [first, other, again] = runs.map((run) => [...run.runs]);
    expect(other).not.toEqual(first);
    expect(again).toEqual(first);
    expect(refunded).toEqual([]);
  });

  test('is one about its own call, also with ids of a provider that are very long', async () => {
    const { send } = await shop([]);
    // No agent has asked about them, so each run ends at once.
    const idOf = (middle: string) => `call-${'a'.repeat(300)}${middle}${'z'.repeat(300)}`;
    const runs = [idOf('1'), idOf('1'), `${idOf('1')}!`, `!${idOf('1')}`].map((id) =>
      send(approvalDecided(id, true)),
    );
    await Promise.all(runs.map(({ done }) => done));
    const [first, again, ...others] = runs.map((run) => [...run.runs][0]);
    expect(first).toBeDefined();
    expect(again).toBe(first);
    expect(new Set([first, ...others]).size).toBe(3);
  });
});

describe("with whenBusy: 'interrupt', a decision stops nothing", () => {
  test('not the answer to what the user wrote instead', async () => {
    const { opened, open: goOn } = gate();
    const script = [{ toolCalls: [refunds(10)] }, { text: 'Fine.', waitFor: opened }];
    const { ask, openTab, load, refunded } = await shop(script, { whenBusy: 'interrupt' });
    const toolCallId = await ask();
    // It still shows the question when the user writes in the other one.
    const [late, tab] = [await openTab(), await openTab()];
    await tab.chat.send('Never mind');
    await vi.waitFor(() => expect(textsIn(tab.chat.getSnapshot().messages)).toContain('Fine.'));

    await late.chat.decide(toolCallId, true);
    goOn();
    for (const { chat, untilIs } of [late, tab]) {
      await untilIs('ready');
      expect(chat.getSnapshot().messages).toEqual((await load()).messages);
    }
    expect((await load()).messages).toMatchObject([
      { role: 'user' },
      { status: 'unfinished', parts: [{ state: 'refused' }] },
      { role: 'user' },
      { status: 'done', parts: [{ text: 'Fine.' }] },
    ]);
    expect(refunded).toEqual([]);
  });

  test('not the one before it, about another call', async () => {
    const calls = [refunds(10), refunds(20)];
    const { ask, send, refunded, finish, load } = await shop([{ toolCalls: calls }, 'Done.'], {
      whenBusy: 'interrupt',
    });
    await ask();
    finish();
    const asked = callsIn((await load()).messages);
    const runs = asked.map(({ toolCallId }) => send(approvalDecided(toolCallId, true)));
    await Promise.all(runs.map(({ done }) => done));
    for (const { names } of runs) expect(names.at(-1)).toBe('m4trix:run.completed');
    expect(refunded).toEqual([10, 20]);
    expect(textsIn((await load()).messages)).toEqual(['Refund me', 'Done.']);
  });

  test('also when the network says so, and the decision does not come from the page', async () => {
    const { opened, open: goOn } = gate();
    const script = [
      { toolCalls: [refunds(10)] },
      { text: 'Fine.', waitFor: opened },
      { text: 'Hello.', waitFor: new Promise<void>(() => {}) },
      'As you like.',
    ];
    const agent = LoopAgent.of('support', {
      model: scriptedModel(script),
      tools: [
        Tool.of({ name: 'refund', description: 'Gives money back' })
          .needsApproval()
          .define(() => 'refunded'),
      ],
    });
    const app = await LoopAgent.network(agent, { whenBusy: 'interrupt' }).start();
    apps.push(app);
    const say = (text: string) => app.start(UserMessage.make({ text }), { contextId: '42' });
    await (await say('Refund me')).outcome();
    const answer = await say('Never mind');
    const decision = ApprovalDecided.make({ toolCallId: 'r10', approved: true });
    const late = await app.start(decision, { contextId: '42' });
    goOn();
    expect(await answer.outcome()).toMatchObject({ status: 'completed' });
    expect(await late.outcome()).toMatchObject({ status: 'completed' });

    // A message does.
    const [next, last] = [await say('Hi'), await say('Or not')];
    expect(await next.outcome()).toMatchObject({ payload: { reason: 'interrupted' } });
    await last.outcome();
  });
});

describe('two tabs that show the same question', () => {
  const asked = { state: 'awaiting-approval' };

  test('both show the first decision, whatever the other one said', async () => {
    const { ask, openTab, finish, refunded, load } = await shop(
      [{ toolCalls: [refunds(10)] }, 'Done.'],
      { whenBusy: 'interrupt' },
    );
    const toolCallId = await ask();
    const [first, second] = [await openTab(), await openTab()];
    expect([first.call(), second.call()]).toMatchObject([asked, asked]);

    first.chat.decide(toolCallId, true);
    await vi.waitFor(() => expect(refunded).toEqual([10]));
    const decided = second.chat.decide(toolCallId, false, 'Too much');
    // Its own at once: nobody has said yet that it was too late.
    expect(second.call()).toMatchObject({ state: 'refused', reason: 'Too much' });
    await decided;
    await vi.waitFor(() => expect(second.call()).toMatchObject({ approved: true }));
    expect(second.call()).not.toHaveProperty('reason');
    finish();

    for (const tab of [first, second]) {
      await tab.untilIs('ready');
      expect(tab.chat.getSnapshot().messages).toEqual((await load()).messages);
    }
    expect(second.showed).toEqual(['awaiting-approval', 'refused', 'running', 'done']);
    const later = await openTab();
    expect(later.call()).toMatchObject({ state: 'done', approved: true });
    expect(refunded).toEqual([10]);
  });

  test.each([
    { approved: true, showed: ['awaiting-approval', 'running', 'refused'] },
    { approved: false, showed: ['awaiting-approval', 'refused'] },
  ])('one that has missed all since then shows that too ($approved)', async (says) => {
    const { ask, openTab, finish, send, load, refunded } = await shop([
      { toolCalls: [refunds(10)] },
      'Fine.',
      'Bye.',
    ]);
    const toolCallId = await ask();
    const late = await openTab();
    finish();
    await send(approvalDecided(toolCallId, false, 'Too much')).done;
    await send(userMessage('Thanks')).done;

    await late.chat.decide(toolCallId, says.approved);
    await late.untilIs('ready');
    expect(late.chat.getSnapshot().messages).toEqual((await load()).messages);
    expect(late.chat.getSnapshot().messages).toHaveLength(4);
    expect(late.showed).toEqual(says.showed);
    expect(refunded).toEqual([]);
  });

  test.each([
    false,
    true,
  ])('and when both decide at the same moment, with follow: %s', async (follow) => {
    const { ask, openTab, finish, refunded, load } = await shop(
      [{ toolCalls: [refunds(10)] }, 'Done.'],
      { whenBusy: 'interrupt' },
    );
    const toolCallId = await ask();
    const [first, second] = [await openTab(follow), await openTab(follow)];
    const decided = [
      first.chat.decide(toolCallId, true),
      second.chat.decide(toolCallId, false, 'Too much'),
    ];
    await Promise.all(decided);
    await vi.waitFor(() => expect(refunded).toEqual([10]));
    finish();
    for (const tab of [first, second]) {
      await tab.untilIs('ready');
      expect(tab.call()).toMatchObject({ state: 'done', approved: true });
      expect(tab.call()).not.toHaveProperty('reason');
      expect(tab.chat.getSnapshot().messages).toEqual((await load()).messages);
    }
  });

  test('either can stop what the first decision has begun', async () => {
    const { ask, openTab, refunded, stopped } = await shop([{ toolCalls: [refunds(10)] }]);
    const toolCallId = await ask();
    const [first, second] = [await openTab(), await openTab()];
    first.chat.decide(toolCallId, true);
    await vi.waitFor(() => expect(refunded).toEqual([10]));
    await second.chat.decide(toolCallId, false);

    await second.chat.stop();
    expect(stopped).toHaveBeenCalledTimes(1);
    for (const tab of [first, second]) {
      await tab.untilIs('ready');
      expect(tab.call()).toMatchObject({ state: 'outcome-unknown', approved: true });
    }
  });
});
