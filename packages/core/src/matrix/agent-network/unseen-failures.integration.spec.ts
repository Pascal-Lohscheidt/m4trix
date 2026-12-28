import { Effect, Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream, type SseProxyConsumerOptions } from '../io/proxy-consumer.js';
import type { ExposedAPI } from '../io/types.js';
import type { NetworkLogger } from '../logger.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName } from './channel.js';
import type { RunHandle } from './run-options.js';
import type { RunningNetwork } from './running-network.js';

/**
 * Clients read a general sentence in place of an error's message. So a failure that no code of the
 * app is told of is logged, once, or nobody would ever know of it.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({ how: S.String }));
const Part = AgentNetworkEvent.of('part', S.Struct({ how: S.String }));
const Done = AgentNetworkEvent.of('done', S.Struct({}));

const cause = new Error('connect ECONNREFUSED 10.0.0.7');
const wrongKey = Object.assign(new Error('401: sk-123 is no key'), { cause });

type LogError = Required<NetworkLogger>['error'];
let error: ReturnType<typeof vi.fn<LogError>>;
let app: RunningNetwork;
/** What an agent of the run got in place of the answer it had asked for. */
let told: unknown;

beforeEach(() => {
  error = vi.fn<LogError>();
  told = undefined;
});
afterEach(() => app?.stop());

/** `leader` does what `how` says; `helper` works for it, and fails as it is told. */
function networkOf(options: AgentNetworkSetupOptions = {}) {
  return AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      const leader = Agent.of('leader')
        .listensTo([Go])
        .emits([Part, Done])
        .logic(async ({ triggerEvent, emit, ask, run, start, signal }) => {
          const { how } = triggerEvent.payload;
          const note = (error: unknown): void => {
            told = error;
          };
          if (how === 'throw') throw wrongKey;
          if (how === 'wait') {
            await new Promise((resolve) => signal.addEventListener('abort', resolve));
          }
          if (how === 'part') emit(Part.make({ how: 'throw' }));
          if (how === 'ask') await ask(Part.make({ how: 'throw' }), Done).catch(note);
          if (how === 'ask in vain') {
            await ask(Part.make({ how: 'throw later' }), Done, { timeout: 5 }).catch(note);
          }
          if (how === 'run') await run(Part.make({ how: 'throw' }), { until: Done }).catch(note);
          if (how === 'start') told = await (await start(Part.make({ how: 'throw' }))).outcome();
        });
      const helper = Agent.of('helper')
        .listensTo([Part])
        .emits([Done])
        .logic(async ({ triggerEvent }) => {
          if (triggerEvent.payload.how === 'throw later') await vi.waitUntil(() => told);
          throw wrongKey;
        });
      registerAgent(leader).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(helper).subscribe(mainChannel).publishTo(mainChannel);
    },
    { ...options, logger: { warn: () => {}, error } },
  );
}

async function begin(options?: AgentNetworkSetupOptions): Promise<RunningNetwork> {
  app = await networkOf(options).start();
  return app;
}

const ids = { runId: 'r', contextId: 'c' };

/** A request for `Go`, read to its end. */
async function request(
  api: ExposedAPI,
  how: string,
  signal?: AbortSignal,
  runId = ids.runId,
): Promise<string[]> {
  const names: string[] = [];
  const request = new Request('http://test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ how }),
    signal,
  });
  await api.createStream({ ...ids, runId, request }, async (events) => {
    for await (const { name } of events) names.push(name);
  });
  return names;
}

const sse = (options: SseProxyConsumerOptions = {}) =>
  registerSSEStream({ triggerEvents: [Go], ...options });

const over = (): Promise<unknown> => Effect.runPromise(app.plane.awaitRunEnd(ids.runId));

describe('a run that fails is logged', () => {
  type Begin = (how: string, options?: SseProxyConsumerOptions) => Promise<unknown>;
  const ways: Array<[string, Begin]> = [
    ['a request', async (how, options) => request((await begin()).expose(sse(options)), how)],
    [
      'a request to a network that was not started',
      (how, options) => request(networkOf().expose(sse(options)), how),
    ],
    [
      'an onRequest',
      async (how, options) => {
        const onRequest: SseProxyConsumerOptions['onRequest'] = ({ emitStartEvent }) =>
          emitStartEvent({ event: Go.make({ how }) });
        await request((await begin()).expose(sse({ ...options, onRequest })), how);
      },
    ],
    [
      'publish of a handle',
      async (how, options) => {
        const api = (await begin()).expose(sse(options));
        await api.publish(Go.make({ how }), { meta: ids });
        await over();
      },
    ],
  ];

  test.each(ways)('that %s began, with the error itself', async (_, run) => {
    await run('throw');
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), wrongKey, {
      ...ids,
      agentId: 'leader',
      kind: 'agent-error',
    });
    const [text, logged] = error.mock.calls[0] ?? [];
    expect(text).toBe('[m4trix] run r failed (agent-error) in agent "leader":');
    expect(logged).toBe(wrongKey);
  });

  test.each(ways)('that %s began, whatever it failed of', async (_, run) => {
    await run('wait', { maxDuration: 20 });
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(error).toHaveBeenCalledExactlyOnceWith(
      '[m4trix] run r failed (max-duration):',
      expect.objectContaining({ kind: 'max-duration' }),
      { ...ids, kind: 'max-duration' },
    );
  });

  test('that began with a publish to the plane', async () => {
    await begin();
    await Effect.runPromise(
      app.plane.publish(ChannelName('main'), Go.makeBound(ids, { how: 'throw' })),
    );
    await over();
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), wrongKey, {
      ...ids,
      agentId: 'leader',
      kind: 'agent-error',
    });
  });

  test('only when it fails', async () => {
    const api = (await begin()).expose(sse({ reconnectWindow: 0 }));
    expect((await request(api, 'nothing')).at(-1)).toBe('m4trix:run.completed');
    const leaving = new AbortController();
    const reading = request(api, 'wait', leaving.signal, 'r2').catch(() => {});
    await vi.waitFor(async () =>
      expect(await app.history({ ...ids, runId: 'r2' }).run()).toHaveLength(1),
    );
    leaving.abort();
    await reading;
    await app.stop();
    expect(error).not.toHaveBeenCalled();
  });

  test('not when who began it is told: app.start, app.run', async () => {
    await begin();
    const run = await app.start(Go.make({ how: 'throw' }));
    expect(await run.outcome()).toMatchObject({ error: wrongKey });
    await expect(app.run(Go.make({ how: 'throw' }), { until: Done })).rejects.toThrow('sk-123');
    await app.stop();
    expect(error).not.toHaveBeenCalled();
  });

  test.each(['run', 'start'])('not when it was begun in another one, by %s', async (how) => {
    const api = (await begin()).expose(sse());
    expect((await request(api, how)).at(-1)).toBe('m4trix:run.completed');
    expect(told).toMatchObject(how === 'run' ? { cause: wrongKey } : { error: wrongKey });
    await app.stop();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('an error of an agent that the run survives is logged', () => {
  const ended = async (run: RunHandle): Promise<void> => {
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
  };

  test('with `onAgentError: "continue"`, whoever began the run', async () => {
    await begin({ onAgentError: 'continue' });
    await ended(await app.start(Go.make({ how: 'part' }), ids));
    expect(error).toHaveBeenCalledExactlyOnceWith(
      '[m4trix] agent "helper" failed in run r (agent-error), which goes on:',
      wrongKey,
      { ...ids, agentId: 'helper', kind: 'agent-error' },
    );
  });

  test('not when an `ask` tells who asked', async () => {
    await begin({ onAgentError: 'continue' });
    await ended(await app.start(Go.make({ how: 'ask' }), ids));
    expect(told).toMatchObject({ _tag: 'AskFailedError', cause: wrongKey });
    expect(error).not.toHaveBeenCalled();
  });

  test('when who asked had given up before', async () => {
    await begin();
    await ended(await app.start(Go.make({ how: 'ask in vain' }), ids));
    expect(told).toMatchObject({ _tag: 'AskTimeoutError' });
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('agent "helper" failed'),
      wrongKey,
      { ...ids, agentId: 'helper', kind: 'agent-error' },
    );
  });
});
