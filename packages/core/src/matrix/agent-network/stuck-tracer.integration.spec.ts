import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { Tool } from '../tool.js';
import { type NetworkTracer, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';

/** What traces a run must not be able to stop it: a hook that never resolves holds up nobody for long. */

const Asked = AgentNetworkEvent.of('asked', S.Struct({}));
const Found = AgentNetworkEvent.of('found', S.Struct({}));
const Answered = AgentNetworkEvent.of('answered', S.Struct({}));

type Hook = keyof NetworkTracer;
const HOOKS: readonly Hook[] = [
  'onRunStart',
  'onEventPublish',
  'onAgentInvokeStart',
  'onAgentInvokeEnd',
  'onUsage',
  'onRunEnd',
  'flush',
];

/** A tracer whose `stuck` hooks answer only once it is let go. */
function tracerWith(stuck: readonly Hook[]) {
  let letGo = (): void => {};
  let isStuck = true;
  const held = new Promise<void>((resolve) => {
    letGo = () => {
      isStuck = false;
      resolve();
    };
  });
  const tracer = Object.fromEntries(
    HOOKS.map((hook) => [
      hook,
      async (first: never) => {
        if (isStuck && stuck.includes(hook)) await held;
        return (noopNetworkTracer[hook] as ((given: never) => unknown) | undefined)?.(first);
      },
    ]),
  ) as unknown as NetworkTracer;
  return { tracer, letGo: () => letGo() };
}

const lookUp = Tool.of({ name: 'look-up', description: 'Looks something up' }).define(
  async ({ reportUsage }) => {
    reportUsage({ inputTokens: 1, outputTokens: 1 });
    return 'found';
  },
);

/** `asked` is looked up, and answered by a second agent. */
function tracedNetwork(networkTracer: NetworkTracer) {
  const logged: unknown[][] = [];
  const log = (...args: unknown[]) => void logged.push(args);
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(
        Agent.of('finder')
          .listensTo([Asked])
          .emits([Found])
          .tools(lookUp)
          .logic(async ({ tools, emit }) => {
            await tools.get(lookUp).execute({});
            emit(Found.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
      registerAgent(
        Agent.of('writer')
          .listensTo([Found])
          .emits([Answered])
          .logic(async ({ emit }) => {
            emit(Answered.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(client);
      endsOn(Answered);
    },
    { networkTracer, logger: { warn: log, error: log } },
  );
  return { network, logged };
}

const pass = (millis: number): Promise<void> =>
  letTimePass(new Promise((resolve) => setTimeout(resolve, millis)), 100);

/** Milliseconds that `work` takes, by the clock of the spec. */
async function millisFor(work: () => Promise<unknown>): Promise<number> {
  const from = Date.now();
  await letTimePass(work(), 10);
  return Date.now() - from;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(HOOKS)('a tracer whose %s never resolves', (hook) => {
  test('holds up a run for some seconds, once, and is told of in the log', async () => {
    const { tracer } = tracerWith([hook]);
    const { network, logged } = tracedNetwork(tracer);
    const app = await network.start();
    const ask = () => app.run(Asked.make({}), { until: Answered });

    expect(await millisFor(ask)).toBeLessThan(5_500);
    await pass(10_000);
    // From then on nothing waits for it.
    expect(await millisFor(ask)).toBeLessThan(500);
    expect(await millisFor(() => app.stop())).toBeLessThan(500);

    expect(logged).toEqual([
      [expect.stringContaining(`network tracer ${hook}`), expect.any(Error)],
    ]);
  });

  test('does not keep the response to a request open', async () => {
    const { tracer } = tracerWith([hook]);
    const { network } = tracedNetwork(tracer);
    const api = network.expose(registerSSEStream({ triggerEvents: [Asked] }));
    const post = async (): Promise<string> => {
      const request = new Request('http://test/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      return (await FetchEndpoint.from(api).handler()(request)).text();
    };
    let body = '';
    const took = await millisFor(async () => {
      body = await post();
    });

    expect(body).toContain('event: answered');
    expect(took).toBeLessThan(5_500);
  });
});

test('a tracer that answers again is waited for again, as long as it takes', async () => {
  const slow = tracerWith(['onRunStart']);
  const onRunStart: NetworkTracer['onRunStart'] = async (run) => {
    await slow.tracer.onRunStart(run);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  };
  const { network, logged } = tracedNetwork({ ...slow.tracer, onRunStart });
  const app = await network.start();
  const ask = () => app.run(Asked.make({}), { until: Answered });

  expect(await millisFor(ask)).toBeGreaterThanOrEqual(5_000);
  expect(await millisFor(ask)).toBeLessThan(500);
  slow.letGo();
  await pass(5_000);
  const took = await millisFor(ask);
  expect(took).toBeGreaterThanOrEqual(3_000);
  expect(took).toBeLessThan(3_500);
  await letTimePass(app.stop(), 10);

  expect(logged).toHaveLength(1);
});
