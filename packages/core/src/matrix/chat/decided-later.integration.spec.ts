// @vitest-environment node
/**
 * A question that outlives the process that asked it: whoever is there when the person decides goes
 * on from what the store has. The tool runs once, or not at all, and then somebody is told why.
 */
import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { unique } from '../agent-network/stores/contract-fixtures.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { sharedStores } from '../agent-network/stores/shared-stores.spec-helper.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { chatEndpoint } from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import { type Chat, createChat } from './create-chat.js';
import { followRun } from './follow-run.js';
import { approvalDecided, type ChatStartEvent, userMessage } from './page-events.js';
import type { StoredChat } from './stored-chat.js';
import { gate, refunds } from './support-chat.spec-helper.js';

const apps: RunningNetwork[] = [];
const pages: Chat[] = [];
afterEach(async () => {
  for (const page of pages.splice(0)) page.close();
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** The processes of a shop, one after the other or at once, and what they gave back in all. */
function shopOn(store: AgentNetworkStore) {
  const name = unique('shop');
  const contextId = unique('chat');
  const refunded: unknown[] = [];
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval()
    .define(({ input }) => {
      refunded.push(input);
      return `${input.amount} refunded`;
    });

  const startProcess = async (script: ModelScript) => {
    const model = scriptedModel(script);
    const agent = LoopAgent.of('support', { model, tools: [refund] });
    const app = await LoopAgent.network(agent, { store, name }).start();
    apps.push(app);
    const endpoint = chatEndpoint(app, {
      auth: ({ request }) => ({
        allowed: true,
        principal: { id: request.headers.get('x-user') ?? 'ada' },
      }),
    });
    const server = (url: string, init: RequestInit) =>
      endpoint.fetch(new Request(new URL(url, 'http://test'), init));
    const as = (user = 'ada', chat = contextId) => {
      const about = { fetch: server, headers: { 'x-user': user } };
      const url = `/api/chat?chat=${chat}`;
      const load = async () => (await (await server(url, about)).json()) as StoredChat;
      return {
        /** Sends it, and reads what comes of it. */
        send: async (event: ChatStartEvent) => {
          const names: string[] = [];
          const runs = new Set<string>();
          for await (const { name, meta } of followRun(url, { ...about, start: event })) {
            if (!name.endsWith('-delta')) names.push(name);
            runs.add(meta.runId);
          }
          return { names, runs: [...runs] };
        },
        load,
        calls: async () =>
          (await load()).messages
            .flatMap(({ parts }) => [...parts])
            .filter((part): part is ChatToolPart => part.type === 'tool-call'),
        openTab: async () => {
          const tab = createChat({ url, ...about });
          pages.push(tab);
          tab.subscribe(() => {});
          await vi.waitFor(() => expect(tab.getSnapshot().status).not.toBe('loading'));
          return tab;
        },
      };
    };
    return { app, model, as, ...as() };
  };

  /** Asks in a process that is gone after that. */
  const ask = async (...amounts: number[]): Promise<string[]> => {
    const { app, send, calls } = await startProcess([{ toolCalls: amounts.map(refunds) }]);
    await send(userMessage('Refund me'));
    const asked = await calls();
    expect(asked.map(({ state }) => state)).toEqual(amounts.map(() => 'awaiting-approval'));
    await app.stop();
    return asked.map(({ toolCallId }) => toolCallId);
  };
  return { contextId, refunded, startProcess, ask };
}

const nothing = ['chat.approval-decided', 'm4trix:run.completed'];

describe.each(sharedStores)('a decision in another process, %s', (_, create) => {
  let shared: ReturnType<typeof create>;
  beforeAll(async () => {
    shared = create();
    await shared.setUp?.();
  }, 60_000);
  afterAll(async () => shared.close?.());

  test('runs the tool once, with what was shown, however many decide in however many', async () => {
    const { ask, startProcess, refunded } = shopOn(shared.store);
    const [toolCallId = ''] = await ask(10);
    const processes = await Promise.all([startProcess(['Done.']), startProcess(['Done.'])]);
    const yes = approvalDecided(toolCallId, true);
    const runs = await Promise.all([...processes, ...processes].map(({ send }) => send(yes)));
    runs.push(await processes[0].send(approvalDecided(toolCallId, false)));

    expect(refunded).toEqual([{ amount: 10 }]);
    for (const run of runs) expect(run).toEqual(runs[0]);
    expect(runs[0]?.names).toEqual([
      'chat.approval-decided',
      'chat.tool-started',
      'chat.tool-finished',
      'chat.assistant-message',
      'm4trix:run.completed',
    ]);
    for (const { load } of processes) {
      expect((await load()).messages.at(-1)).toMatchObject({
        status: 'done',
        parts: [{ state: 'done', approved: true, output: '10 refunded' }, { text: 'Done.' }],
      });
    }
  });

  test('is the first of two that say something else, for both', async () => {
    const { ask, startProcess, refunded } = shopOn(shared.store);
    const [toolCallId = ''] = await ask(10);
    const processes = await Promise.all([startProcess(['Well.']), startProcess(['Well.'])]);
    const [yes, no] = [approvalDecided(toolCallId, true), approvalDecided(toolCallId, false)];
    const [one, other] = await Promise.all([processes[0].send(yes), processes[1].send(no)]);

    expect(one).toEqual(other);
    const [call] = await processes[0].calls();
    expect(call?.state).toBe(refunded.length === 1 ? 'done' : 'refused');
    expect(call?.approved).toBe(refunded.length === 1);
  });

  test('may be about one call here and the other one there', async () => {
    const { ask, startProcess, refunded } = shopOn(shared.store);
    const [r10 = '', r20 = ''] = await ask(10, 20);
    const processes = await Promise.all([startProcess(['Both.']), startProcess(['Both.'])]);
    const [one, other] = await Promise.all([
      processes[0].send(approvalDecided(r10, true)),
      processes[1].send(approvalDecided(r20, true)),
    ]);

    expect(one.runs).not.toEqual(other.runs);
    expect(refunded.sort()).toEqual([{ amount: 10 }, { amount: 20 }]);
    expect(await processes[0].calls()).toMatchObject([{ state: 'done' }, { state: 'done' }]);
  });

  test('does nothing for a chat that was deleted, and the page shows that it is gone', async () => {
    const { ask, startProcess, refunded, contextId } = shopOn(shared.store);
    const [toolCallId = ''] = await ask(10);
    const { app, model, openTab, send } = await startProcess([]);
    const tab = await openTab();
    await app.deleteConversation({ contextId, principal: { id: 'ada' } });

    await tab.decide(toolCallId, true);
    await vi.waitFor(() => expect(tab.getSnapshot()).toMatchObject({ messages: [] }));
    expect(tab.getSnapshot().status).toBe('ready');
    expect((await send(approvalDecided(toolCallId, true))).names).toEqual(nothing);
    expect(refunded).toEqual([]);
    expect(model.requests).toEqual([]);
  });

  test('about a call that was never asked about does nothing, nor does it take the place of one', async () => {
    const { ask, startProcess, refunded } = shopOn(shared.store);
    const [toolCallId = ''] = await ask(10);
    const { send, calls, as } = await startProcess(['Done.']);
    expect((await send(approvalDecided('nobody', true))).names).toEqual(nothing);
    // Somebody else who has the id, in the chat with the same id, and in one that is empty.
    for (const other of [as('bob'), as('ada', 'empty')]) {
      expect((await other.send(approvalDecided(toolCallId, true))).names).toEqual(nothing);
      expect(await other.load()).toEqual({ messages: [], after: expect.any(String) });
    }
    expect(refunded).toEqual([]);
    expect(await calls()).toMatchObject([{ state: 'awaiting-approval' }]);

    await send(approvalDecided(toolCallId, true));
    expect(refunded).toEqual([{ amount: 10 }]);
  });

  test('comes too late once the user has written instead, and the page shows that', async () => {
    const { ask, startProcess, refunded } = shopOn(shared.store);
    const [toolCallId = ''] = await ask(10);
    const answer = gate();
    const here = await startProcess([{ text: 'Fine.', waitFor: answer.opened }]);
    const there = await startProcess([]);
    const tab = await there.openTab();
    const turn = here.send(userMessage('Keep it'));
    await vi.waitFor(() => expect(here.model.requests).toHaveLength(1));

    // While the turn goes on elsewhere: it waits for that.
    const decided = tab.decide(toolCallId, true);
    expect(tab.getSnapshot().status).toBe('running');
    answer.open();
    await Promise.all([decided, turn]);
    // Up to 2 seconds until a process has heard what another one did.
    await vi.waitFor(() => expect(tab.getSnapshot().status).toBe('ready'), 10_000);

    expect(refunded).toEqual([]);
    expect(there.model.requests).toEqual([]);
    expect(tab.getSnapshot().messages).toEqual((await there.load()).messages);
    expect(await there.calls()).toMatchObject([{ state: 'refused' }]);
    // The model knows why as well.
    expect(JSON.stringify(here.model.requests[0]?.messages)).toContain(
      'not run: it needed the approval of the user, who wrote a new message instead',
    );
  });
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe('a decision after a long time', () => {
  /** A store whose clock, and that of the app, can be set forward. */
  const aged = (options: Parameters<typeof createInMemoryNetworkStore>[0]) => {
    let ahead = 0;
    const clock = { currentTimeMillisUnsafe: () => Date.now() + ahead };
    return {
      store: createInMemoryNetworkStore({ durable: true, clock, ...options }),
      pass: (millis: number) => {
        ahead += millis;
      },
    };
  };

  test('runs the tool, and is remembered for as long as the chat', async () => {
    const { store, pass } = aged({ ttl: Number.POSITIVE_INFINITY });
    const { ask, startProcess, refunded } = shopOn(store);
    const [toolCallId = ''] = await ask(10);
    pass(35 * DAY);
    const { app, send } = await startProcess(['Done.']);
    const first = await send(approvalDecided(toolCallId, true));
    expect(refunded).toEqual([{ amount: 10 }]);
    await app.stop();

    pass(35 * DAY);
    const { send: sendLater, model } = await startProcess(['Again.']);
    expect(await sendLater(approvalDecided(toolCallId, true))).toEqual(first);
    expect(refunded).toEqual([{ amount: 10 }]);
    expect(model.requests).toEqual([]);
  });

  test('does nothing once the store has dropped the chat: in memory after 30 minutes', async () => {
    const { store, pass } = aged({});
    const { ask, startProcess, refunded } = shopOn(store);
    const [toolCallId = ''] = await ask(10);
    pass(30 * MINUTE);
    const { send, load } = await startProcess([]);
    expect((await send(approvalDecided(toolCallId, true))).names).toEqual(nothing);
    expect(refunded).toEqual([]);
    expect(await load()).toEqual({ messages: [], after: expect.any(String) });
  });
});
