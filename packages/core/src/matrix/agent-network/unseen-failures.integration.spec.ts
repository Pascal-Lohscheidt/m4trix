import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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

describe('an agent that fails after its run is over is logged', () => {
  const Answer = AgentNetworkEvent.of('answer', S.Struct({}));
  type Leader = {
    readonly answer: () => void;
    readonly complete: () => void;
    readonly fail: (error: unknown) => void;
    readonly signal: AbortSignal;
  };
  const leaderOf = (logic: (ctx: Leader) => Promise<void>) =>
    Agent.of('leader')
      .listensTo([Part])
      .emits([Answer])
      .logic(({ emit, complete, fail, signal }) =>
        logic({ answer: () => emit(Answer.make({})), complete, fail, signal }).finally(isOver),
      );

  let isOver: () => void;
  let over: Promise<void>;
  beforeEach(() => {
    over = new Promise((resolve) => {
      isOver = resolve;
    });
  });

  /** Runs `logic` to its end, in a run of its own or in one that another run begins. */
  async function play(
    logic: (ctx: Leader) => Promise<void>,
    { asChild = false, ...options }: AgentNetworkSetupOptions & { asChild?: boolean } = {},
  ): Promise<RunHandle> {
    app = await AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        const parent = Agent.of('parent')
          .listensTo([Go])
          .emits([Part])
          .logic(async ({ run }) => {
            await run(Part.make({ how: '' }), { until: Answer, runId: 'child' });
          });
        registerAgent(parent).subscribe(mainChannel).publishTo(mainChannel);
        registerAgent(leaderOf(logic)).subscribe(mainChannel).publishTo(mainChannel);
      },
      { ...options, logger: { warn: () => {}, error } },
    ).start();
    const handle = asChild
      ? await app.start(Go.make({ how: '' }), ids)
      : await app.start(Part.make({ how: '' }), { ...ids, until: Answer });
    // Asked at once: that the run itself fails is not what is logged here.
    void handle.outcome();
    await over;
    // What follows the end of the logic.
    await new Promise((resolve) => setImmediate(resolve));
    return handle;
  }

  const aborted = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));

  const errorAfter = (end: string) =>
    [
      `[m4trix] agent "leader" failed in run r (agent-error), which had ${end} before:`,
      wrongKey,
      { ...ids, agentId: 'leader', kind: 'agent-error' },
    ] as const;
  const itsError = errorAfter('completed');

  const late: Array<[string, (ctx: Leader) => Promise<void>]> = [
    [
      'it went on after its answer',
      async ({ answer, signal }) => {
        answer();
        await aborted(signal);
        throw wrongKey;
      },
    ],
    [
      'it threw while its answer was on its way',
      async ({ answer }) => {
        answer();
        throw wrongKey;
      },
    ],
    [
      'it had called complete()',
      async ({ complete, signal }) => {
        complete();
        await aborted(signal);
        throw wrongKey;
      },
    ],
    [
      'it calls fail(), and throws the same error',
      async ({ answer, fail, signal }) => {
        answer();
        await aborted(signal);
        fail(wrongKey);
        throw wrongKey;
      },
    ],
    [
      'it calls fail() while its answer is on its way',
      async ({ answer, fail }) => {
        answer();
        fail(wrongKey);
      },
    ],
  ];

  test.each(late)('once: %s', async (_, logic) => {
    const run = await play(logic);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expect(error).toHaveBeenCalledExactlyOnceWith(...itsError);
  });

  test('also with `onAgentError: "continue"`, and when others are not told either', async () => {
    const run = await play(
      async ({ answer }) => {
        answer();
        throw wrongKey;
      },
      { onAgentError: 'continue' },
    );
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expect(error).toHaveBeenCalledExactlyOnceWith(...itsError);
  });

  test('also in a run that was begun in another one', async () => {
    const run = await play(
      async ({ answer, signal }) => {
        answer();
        await aborted(signal);
        throw wrongKey;
      },
      { asChild: true },
    );
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      '[m4trix] agent "leader" failed in run child (agent-error), which had completed before:',
      wrongKey,
      expect.objectContaining({ runId: 'child', agentId: 'leader', kind: 'agent-error' }),
    );
  });

  /** As the clients of OpenAI and Anthropic throw it: only its class says what it is. */
  class APIUserAbortError extends Error {
    constructor() {
      super('Request was aborted.');
    }
  }

  test.each([
    'once it was stopped',
    'while it finishes',
  ])('also in a run that was cancelled: %s', async (when) => {
    const run = await play(async ({ signal }) => {
      void app.cancel(ids.runId);
      await aborted(signal);
      if (when === 'while it finishes') await new Promise((resolve) => setImmediate(resolve));
      throw wrongKey;
    });
    expect(await run.outcome()).toMatchObject({ status: 'cancelled' });
    await app.stop();
    expect(error).toHaveBeenCalledExactlyOnceWith(...errorAfter('been cancelled'));
  });

  test('also in a run that something else has failed', async () => {
    const run = await play(
      async ({ answer, signal }) => {
        answer();
        await aborted(signal);
        throw wrongKey;
      },
      { maxEvents: 1 },
    );
    expect(await run.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'limit-exceeded' } },
    });
    await app.stop();
    expect(error).toHaveBeenCalledExactlyOnceWith(...errorAfter('failed'));
  });

  test('also when its message only sounds like a stop', async () => {
    const booking = new Error('The booking was cancelled, and its payment aborted');
    await play(async ({ answer, signal }) => {
      answer();
      await aborted(signal);
      throw booking;
    });
    await app.stop();
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), booking, expect.anything());
  });

  describe('but not when the end of the run is all that stopped it', () => {
    const server = createServer(() => {
      // Never answers.
    });
    let url: string;
    beforeEach(async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    });
    afterEach(() => {
      server.closeAllConnections();
      server.close();
    });

    const cutOff: Array<[string, (signal: AbortSignal) => Promise<unknown>]> = [
      ['a fetch', (signal) => fetch(url, { signal })],
      [
        'a fetch in an error of its own',
        (signal) =>
          fetch(url, { signal }).catch((cause) => {
            throw Object.assign(new Error('not saved'), {
              cause: Object.assign(new Error('no connection'), { cause }),
            });
          }),
      ],
      ['signal.throwIfAborted()', (signal) => aborted(signal).then(() => signal.throwIfAborted())],
      ['a model call with the client of a provider', thrownAtStop(() => new APIUserAbortError())],
      [
        'the same in code that was minified',
        thrownAtStop(() => {
          class APIUserAbort extends APIUserAbortError {}
          Object.defineProperty(APIUserAbort, 'name', { value: 't' });
          return new APIUserAbort();
        }),
      ],
      [
        'a client that calls it canceled',
        thrownAtStop(() => Object.assign(new Error('canceled'), { name: 'CanceledError' })),
      ],
    ];

    function thrownAtStop(makeError: () => Error): (signal: AbortSignal) => Promise<never> {
      return async (signal) => {
        await aborted(signal);
        throw makeError();
      };
    }

    test.each(
      cutOff.flatMap(([what, work]) => [
        [what, 'completed', work] as const,
        [what, 'cancelled', work] as const,
      ]),
    )('%s, in a run that was %s', async (_, status, work) => {
      let thrown: unknown;
      const run = await play(async ({ answer, signal }) => {
        if (status === 'completed') answer();
        else void app.cancel(ids.runId);
        await work(signal).catch((error) => {
          thrown = error;
          throw error;
        });
      });
      expect(await run.outcome()).toMatchObject({ status });
      await app.stop();
      expect(thrown).toBeInstanceOf(Error);
      expect(error).not.toHaveBeenCalled();
    });

    test('whoever says so: fail() with the reason of the signal', async () => {
      await play(async ({ answer, signal, fail }) => {
        answer();
        await aborted(signal);
        fail(signal.reason);
      });
      await app.stop();
      expect(error).not.toHaveBeenCalled();
    });

    test('an error that has itself as its cause is one all the same', async () => {
      const own: Error & { cause?: unknown } = new Error('not saved');
      own.cause = own;
      await play(async ({ answer, signal }) => {
        answer();
        await aborted(signal);
        throw own;
      });
      await app.stop();
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), own, expect.anything());
    });
  });

  test('nor when it has failed the run itself: the end of that says enough', async () => {
    const run = await play(async ({ fail, signal }) => {
      fail(new Error('first'));
      await aborted(signal);
      throw wrongKey;
    });
    expect(await run.outcome()).toMatchObject({ status: 'failed' });
    await app.stop();
    expect(error).not.toHaveBeenCalled();
  });
});
