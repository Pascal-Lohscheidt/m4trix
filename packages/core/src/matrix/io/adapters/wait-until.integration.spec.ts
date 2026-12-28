import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { scriptedModel } from '../../../testing/index.js';
import { Agent } from '../../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../../agent-network/agent-network-event.js';
import type { RunningNetwork } from '../../agent-network/running-network.js';
import type { AgentNetworkStore } from '../../agent-network/stores/agent-network-store.js';
import { connectionTo } from '../../agent-network/stores/connection.spec-helper.js';
import { onEachWrite } from '../../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../../agent-network/stores/inmemory-network-store.js';
import { chatEndpoint } from '../../chat/chat-endpoint.js';
import { UserMessage } from '../../chat/events.js';
import type { StoredChat } from '../../chat/stored-chat.js';
import { LoopAgent } from '../../loop-agent/loop-agent.js';
import { noopNetworkTracer } from '../../tracing/network-tracer.js';
import { registerSSEStream, type SseProxyConsumerOptions } from '../proxy-consumer.js';
import { FetchEndpoint } from './fetch-endpoint.js';

/**
 * A host may stop a function once it has answered. `waitUntil` tells it what is still going on, and
 * whatever a request leaves behind has to be done when that is.
 */

const Ask = AgentNetworkEvent.of('ask', S.Struct({}));
const Left = AgentNetworkEvent.of('left', S.Struct({}));
const Answer = AgentNetworkEvent.of('answer', S.Struct({}));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A store that needs a moment for each event, as one behind a network does. */
const slowStore = (): AgentNetworkStore =>
  onEachWrite(createInMemoryNetworkStore(), async (_event, goOn) => {
    await sleep(5);
    await goOn();
  });

/** Works until `letGo` is called, or says `left` when it is stopped before. */
function createNetwork(options: AgentNetworkSetupOptions = {}) {
  const store = slowStore();
  let letGo = (): void => {};
  const wait = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let begin = (): void => {};
  const begun = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('answerer')
          .listensTo([Ask])
          .emits([Left, Answer])
          .logic(async ({ emit, signal }) => {
            begin();
            const stopped = new Promise((resolve) => signal.addEventListener('abort', resolve));
            await Promise.race([wait, stopped]);
            emit(signal.aborted ? Left.make({}) : Answer.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Answer);
    },
    { store, ...options },
  );
  const stored = async (): Promise<string[]> =>
    (await store.readContext({ namespace: 'anonymous', contextId: 'c' })).events.map(
      ({ name }) => name,
    );
  return { network, begun, letGo, stored };
}

/** What the host was told to wait for. */
function createHost() {
  const works: Promise<unknown>[] = [];
  let isDone = false;
  return {
    waitUntil: (work: Promise<unknown>): void => {
      works.push(work);
      void Promise.all(works).then(() => {
        isDone = true;
      });
    },
    works,
    isDone: () => isDone,
  };
}

const ids = { requestToContextId: () => 'c', requestToRunId: () => 'r' };
const post = (headers: Record<string, string> = {}): Request =>
  new Request('http://x/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  });

const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const exposing = (options: SseProxyConsumerOptions = {}) =>
  registerSSEStream({ triggerEvents: [Ask], ...options });

describe('waitUntil', () => {
  test('is done when all that a run left behind is stored, though its client is gone', async () => {
    const host = createHost();
    const { network, begun, stored } = createNetwork();
    const api = network.expose(exposing({ reconnectWindow: 0 }));
    const response = await FetchEndpoint.from(api, { ...ids, ...host }).handler()(post());
    await begun;
    expect(host.works).toHaveLength(1);
    expect(host.isDone()).toBe(false);

    await response.body?.cancel();
    expect(await stored()).toEqual(['ask']);
    await Promise.all(host.works);
    expect(await stored()).toEqual(['ask', 'left', 'm4trix:run.cancelled']);
  });

  test('goes on with a run that waits for its client to come back', async () => {
    const host = createHost();
    const { network, letGo, stored } = createNetwork();
    const app = await network.start();
    apps.push(app);
    const endpoint = FetchEndpoint.from(app.expose(exposing({ reconnectWindow: Infinity })), {
      ...ids,
      ...host,
    });
    const response = await endpoint.handler()(post());
    await response.body?.cancel();
    await sleep(20);
    expect(host.isDone()).toBe(false);

    letGo();
    await Promise.all(host.works);
    expect(await stored()).toEqual(['ask', 'answer', 'm4trix:run.completed']);
  });

  test('goes on with a run that was answered with a 202', async () => {
    const host = createHost();
    const { network, letGo, stored } = createNetwork();
    const app = await network.start();
    apps.push(app);
    const handler = FetchEndpoint.from(app.expose(exposing()), { ...ids, ...host }).handler();
    const response = await handler(post({ accept: 'application/json' }));
    expect(response.status).toBe(202);
    expect(host.works).toHaveLength(1);
    await sleep(20);
    expect(host.isDone()).toBe(false);

    letGo();
    await Promise.all(host.works);
    expect(await stored()).toEqual(['ask', 'answer', 'm4trix:run.completed']);
  });

  test('is done after the trace of a run whose stream was read to its end', async () => {
    const host = createHost();
    let isTraced = false;
    const { network, letGo } = createNetwork({
      networkTracer: {
        ...noopNetworkTracer,
        onRunEnd: async () => {
          await sleep(20);
          isTraced = true;
        },
      },
    });
    const api = network.expose(exposing());
    const response = await FetchEndpoint.from(api, { ...ids, ...host }).handler()(post());
    letGo();
    expect(await response.text()).toContain('m4trix:run.completed');
    await Promise.all(host.works);
    expect(isTraced).toBe(true);
  });

  test('has a client that comes back to a run', async () => {
    const host = createHost();
    const { network, letGo } = createNetwork();
    const app = await network.start();
    apps.push(app);
    const handler = FetchEndpoint.from(app.expose(exposing()), { ...ids, ...host }).handler();
    const { lastEventId } = await (await handler(post({ accept: 'application/json' }))).json();
    const response = await handler(post({ 'last-event-id': lastEventId }));
    expect(host.works).toHaveLength(2);

    letGo();
    expect(await response.text()).toContain('m4trix:run.completed');
    await Promise.all(host.works);
  });

  test('is done only when a shared store knows how the run ended, after a failure too', async () => {
    const host = createHost();
    const inner = createInMemoryNetworkStore({ durable: true });
    let isDown = false;
    let tries = 0;
    const store = connectionTo(inner, async (call, goOn) => {
      if (call !== 'runs.close') return goOn();
      tries++;
      if (isDown) throw new Error('no connection');
      return goOn();
    });
    const { network, letGo } = createNetwork({
      store,
      name: 'support',
      lease: '1 second',
      logger: { warn: vi.fn(), error: vi.fn() },
    });
    const handler = FetchEndpoint.from(network.expose(exposing()), { ...ids, ...host }).handler();
    const answer = await handler(post());
    isDown = true;
    letGo();
    expect(await answer.text()).toContain('m4trix:run.completed');
    // It was tried as often as any event, and once more.
    await vi.waitFor(() => expect(tries).toBeGreaterThan(4));
    expect(host.isDone()).toBe(false);

    isDown = false;
    await Promise.all(host.works);
    const { events } = await inner.readContext({ namespace: 'anonymous', contextId: 'c' });
    expect(events.map(({ name }) => name)).toEqual(['ask', 'answer', 'm4trix:run.completed']);
  });

  test('is done after the lease at the latest: others end the run then', async () => {
    const host = createHost();
    const inner = createInMemoryNetworkStore({ durable: true });
    const store = connectionTo(inner, async (call, goOn) => {
      if (call === 'runs.close') throw new Error('no connection');
      return goOn();
    });
    const { network, letGo } = createNetwork({
      store,
      name: 'support',
      lease: '200 millis',
      logger: { warn: vi.fn(), error: vi.fn() },
    });
    const handler = FetchEndpoint.from(network.expose(exposing()), { ...ids, ...host }).handler();
    const answer = await handler(post());
    letGo();
    expect(await answer.text()).toContain('m4trix:run.completed');
    await Promise.all(host.works);
  });

  test('does not reject, whatever becomes of a request', async () => {
    const host = createHost();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const { network } = createNetwork({
      logger,
      store: onEachWrite(createInMemoryNetworkStore(), async () => {
        throw new Error('disk full');
      }),
    });
    const denied = network.expose(exposing({ auth: () => ({ allowed: false }) }));
    const refused = await FetchEndpoint.from(denied, { ...ids, ...host }).handler()(post());
    expect(refused.status).toBe(401);

    const failing = FetchEndpoint.from(network.expose(exposing()), { ...ids, ...host });
    expect(await (await failing.handler()(post())).text()).toContain('m4trix:run.failed');
    expect(host.works).toHaveLength(1);
    await Promise.all(host.works);
  });

  test('begins no run when the host cannot be told', async () => {
    const { network, stored } = createNetwork();
    const waitUntil = (): void => {
      throw new Error('called outside of a request');
    };
    const handler = FetchEndpoint.from(network.expose(exposing()), { ...ids, waitUntil }).handler();
    await expect(handler(post())).rejects.toThrow('called outside of a request');
    await sleep(20);
    expect(await stored()).toEqual([]);
  });

  test('has the chat stored that nobody waited for', async () => {
    const host = createHost();
    const support = LoopAgent.of('support', {
      model: scriptedModel([{ text: ['It ', 'has ', 'shipped.'] }]),
    });
    const start = () => LoopAgent.network(support, { store: slowStore() }).start();
    let app: ReturnType<typeof start> | undefined;
    const startOnce = async () => {
      app ??= start();
      return app;
    };
    const chat = chatEndpoint(startOnce, { reconnectWindow: Infinity, ...host });
    const url = 'http://x/?chat=c';
    const response = await chat.POST(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: UserMessage.name, payload: { text: 'Where is it?' } }),
      }),
    );
    await response.body?.cancel();
    await Promise.all(host.works);

    const { messages } = (await (await chat.GET(new Request(url))).json()) as StoredChat;
    expect(messages.at(-1)).toMatchObject({
      role: 'assistant',
      status: 'done',
      parts: [{ type: 'text', text: 'It has shipped.' }],
    });
    apps.push(await startOnce());
  });
});
