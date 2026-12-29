// @vitest-environment node
/**
 * A deploy in the middle of what a person has allowed: the new server is there already, and the old
 * one stops. The decision counts once, what it allows is done once, and who follows it sees all.
 */
import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { unique } from '../agent-network/stores/contract-fixtures.js';
import { sharedStores } from '../agent-network/stores/shared-stores.spec-helper.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { chatEndpoint } from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import { followRun } from './follow-run.js';
import { approvalDecided, type ChatStartEvent, userMessage } from './page-events.js';
import type { StoredChat } from './stored-chat.js';
import { gate, refunds } from './support-chat.spec-helper.js';

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** A shop with one address, behind which one server takes the place of the other. */
function shopOn(store: AgentNetworkStore) {
  const name = unique('shop');
  const url = `/api/chat?chat=${unique('chat')}`;
  /** Who gave how much back. */
  const refunded: string[] = [];

  /** A server, which works on a refund until `paid` resolves. */
  const start = async (
    by: string,
    script: ModelScript,
    paid: Promise<void> = Promise.resolve(),
  ) => {
    const aborted = vi.fn();
    const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
      .input(S.Struct({ amount: S.Number }))
      .output(S.String)
      .needsApproval()
      .define(({ input, once, signal }) =>
        once('pay', async () => {
          signal.addEventListener('abort', aborted);
          refunded.push(`${input.amount} by ${by}`);
          await paid;
          return `${input.amount} refunded by ${by}`;
        }),
      );
    const model = scriptedModel(script);
    const logger = { warn: vi.fn(), error: vi.fn() };
    const agent = LoopAgent.of('support', { model, tools: [refund] });
    const app = await LoopAgent.network(agent, { store, name, logger }).start();
    apps.push(app);
    const { fetch } = chatEndpoint(app);
    const server = (path: string, init: RequestInit) =>
      fetch(new Request(new URL(path, 'http://test'), init));
    return { app, model, logger, server, aborted };
  };
  type Server = Awaited<ReturnType<typeof start>>;

  let current: Server['server'];
  /** Of its answers, one after the other. */
  const statuses: number[] = [];
  const line = async (path: string, init: RequestInit) => {
    const response = await current(path, init);
    statuses.push(response.status);
    return response;
  };
  /** Sends it, and reads what comes of it, from whoever is there. */
  const send = (event: ChatStartEvent, to = line) => {
    const names: string[] = [];
    const runs = new Set<string>();
    const read = async (): Promise<void> => {
      for await (const { name, meta } of followRun(url, { start: event, fetch: to })) {
        if (!name.endsWith('-delta')) names.push(name.replace('m4trix:', ''));
        runs.add(meta.runId);
      }
    };
    return { names, runs, done: read() };
  };
  const load = async () => (await (await line(url, {})).json()) as StoredChat;
  const calls = async () =>
    (await load()).messages
      .flatMap(({ parts }) => [...parts])
      .filter((part): part is ChatToolPart => part.type === 'tool-call');
  return {
    refunded,
    statuses,
    start,
    send,
    load,
    calls,
    /** From now on, requests go to `server`. */
    use: ({ server }: Server) => {
      current = server;
    },
    ask: async (): Promise<string> => {
      await send(userMessage('Refund me')).done;
      return (await calls())[0]?.toolCallId ?? '';
    },
  };
}

const asks = { toolCalls: [refunds(10)] };
const begun = ['chat.approval-decided', 'chat.tool-started'];
const ended = ['chat.tool-finished', 'chat.assistant-message', 'run.completed'];

describe.each(sharedStores)('a decision while a new version is deployed, %s', (_, create) => {
  let shared: ReturnType<typeof create>;
  beforeAll(async () => {
    shared = create();
    await shared.setUp?.();
  }, 60_000);
  afterAll(async () => shared.close?.());

  test('whose tool is at work has it finish there, and goes on in the new one', async () => {
    const { ask, start, use, send, refunded, load } = shopOn(shared.store);
    const paid = gate();
    const old = await start('old', [asks], paid.opened);
    use(old);
    const toolCallId = await ask();
    const decision = send(approvalDecided(toolCallId, true));
    await vi.waitFor(() => expect(refunded).toHaveLength(1));

    const next = await start('new', ['Done.']);
    use(next);
    const stopped = old.app.stop();
    await vi.waitFor(() => expect(old.aborted).toHaveBeenCalled());
    // Another tab, which has reached the new one already.
    const again = send(approvalDecided(toolCallId, true));
    paid.open();
    await Promise.all([stopped, decision.done, again.done]);

    expect(refunded).toEqual(['10 by old']);
    // The new one begins the tool again, and hears from `once` what came of it.
    const [, started] = begun;
    expect(decision.names).toEqual([...begun, 'run.recovered', started, ...ended]);
    expect(again).toMatchObject({ names: decision.names, runs: decision.runs });
    expect((await load()).messages).toMatchObject([
      { role: 'user' },
      {
        status: 'done',
        parts: [
          { state: 'done', approved: true, output: '10 refunded by old' },
          { type: 'text', text: 'Done.' },
        ],
      },
    ]);
    for (const { logger } of [old, next]) {
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    }
  });

  test('whose tool is done does not have it done again', async () => {
    const { ask, start, use, send, refunded, load } = shopOn(shared.store);
    const old = await start('old', [asks, { text: 'Do', waitFor: new Promise(() => {}) }]);
    use(old);
    const toolCallId = await ask();
    const decision = send(approvalDecided(toolCallId, true));
    await vi.waitFor(() => expect(old.model.requests).toHaveLength(2));

    use(await start('new', ['Done.']));
    await old.app.stop();
    await decision.done;
    expect(refunded).toEqual(['10 by old']);
    const [finished, ...answered] = ended;
    expect(decision.names).toEqual([...begun, finished, 'run.recovered', ...answered]);
    expect((await load()).messages.at(-1)?.parts).toMatchObject([
      { state: 'done', output: '10 refunded by old' },
      { type: 'text', text: 'Done.' },
    ]);
  });

  test('that comes to the old one too late is taken by the new one', async () => {
    const { ask, start, use, send, refunded, calls, statuses } = shopOn(shared.store);
    const old = await start('old', [asks]);
    use(old);
    const toolCallId = await ask();
    const next = await start('new', ['Done.']);
    await old.app.stop();

    const decision = send(approvalDecided(toolCallId, true));
    await vi.waitFor(() => expect(statuses.at(-1)).toBe(503));
    use(next);
    await decision.done;
    expect(refunded).toEqual(['10 by new']);
    expect(decision.names).toEqual([...begun, ...ended]);
    expect(await calls()).toMatchObject([{ state: 'done', approved: true }]);
  });

  test('that waits for its turn waits for it in the new one', async () => {
    const { ask, start, use, send, refunded, load } = shopOn(shared.store);
    const old = await start('old', [asks, { waitFor: new Promise(() => {}) }]);
    use(old);
    const toolCallId = await ask();
    const message = send(userMessage('Never mind'));
    await vi.waitFor(() => expect(old.model.requests).toHaveLength(2));
    const late = send(approvalDecided(toolCallId, true));
    await vi.waitFor(() => expect(late.names).toEqual(['run.queued']));

    use(await start('new', ['Fine.', 'Too late.']));
    await old.app.stop();
    await Promise.all([message.done, late.done]);
    // The user has written instead: the call is not asked about any more.
    expect(refunded).toEqual([]);
    const names = late.names.filter((name) => name !== 'run.queued');
    expect(names).toEqual(['chat.approval-decided', 'run.completed']);
    expect((await load()).messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', parts: [{ type: 'tool-call' }] },
      { role: 'user', parts: [{ text: 'Never mind' }] },
      { role: 'assistant', status: 'done', parts: [{ text: 'Fine.' }] },
    ]);
  });
});
