import type * as Duration from 'effect/Duration';
import { Effect, Schema as S } from 'effect';
import { describe, expect, test } from 'vitest';
import { Agent } from './agent.js';
import { AgentNetwork } from './agent-network/agent-network.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import { createEventPlane } from './agent-network/event-plane.js';
import { createInMemoryNetworkStore } from './agent-network/stores/inmemory-network-store.js';
import { assertDuration, millisOf, toMillis } from './duration.js';
import { FetchEndpoint } from './io/adapters/fetch-endpoint.js';
import { registerSSEStream } from './io/proxy-consumer.js';

const NONE: ReadonlyArray<[string, unknown]> = [
  ['NaN', Number.NaN],
  ['a text that is none', 'soon'],
  ['NaN seconds', { seconds: Number.NaN }],
  ['a pair with NaN', [Number.NaN, 0]],
  ['null', null],
];

describe('durations', () => {
  test('are read as milliseconds', () => {
    expect(toMillis(5)).toBe(5);
    expect(toMillis('2 seconds')).toBe(2_000);
    expect(toMillis({ seconds: 1, milliseconds: 1 })).toBe(1_001);
    expect(toMillis(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(millisOf('1 minute', 'x')).toBe(60_000);
    expect(millisOf(0, 'x')).toBe(0);
  });

  test.each(NONE)('%s is none', (_what, value) => {
    const duration = value as Duration.Input;
    expect(toMillis(duration)).toBeNaN();
    const message = /^app: timeout must be a duration such as '30 seconds', got/;
    expect(() => millisOf(duration, 'app: timeout')).toThrow(message);
    expect(() => assertDuration(duration, 'app: timeout')).toThrow(message);
  });

  test('less than nothing is one, but cannot be waited for', () => {
    expect(() => assertDuration(-1, 'x')).not.toThrow();
    expect(() => millisOf(-1, 'x')).toThrow('x must be a duration such as');
  });
});

describe('NaN is no duration', () => {
  const Go = AgentNetworkEvent.of('go', S.Struct({}));
  const Yes = AgentNetworkEvent.of('yes', S.Struct({}));
  let failure: unknown;
  const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
    registerAgent(
      Agent.of('asker')
        .listensTo([Go])
        .emits([Yes])
        .logic(async ({ ask }) => {
          failure = await ask(Yes.make({}), Yes, { timeout: Number.NaN }).catch((e: unknown) => e);
        }),
    )
      .subscribe(mainChannel)
      .publishTo(createChannel('client').proxy(proxy.sse()));
  });

  test('for the timeouts of runs', async () => {
    await expect(network.start({ idleTimeout: Number.NaN })).rejects.toThrow('idleTimeout must be');
    await expect(network.start({ maxDuration: { seconds: Number.NaN } })).rejects.toThrow(
      'maxDuration must be',
    );
    const app = await network.start();
    await expect(app.start(Go.make({}), { idleTimeout: Number.NaN })).rejects.toThrow(
      'idleTimeout must be',
    );
    expect(() => app.expose(registerSSEStream({ reconnectWindow: Number.NaN }))).toThrow(
      'reconnectWindow must be',
    );
    expect(() => app.expose(registerSSEStream({ maxDuration: Number.NaN }))).toThrow(
      'maxDuration must be',
    );
    await expect(app.stop({ drain: Number.NaN })).rejects.toThrow('drain must be');
    await app.stop();
  });

  test('for how long an answer is waited for', async () => {
    const app = await network.start();
    const run = await app.start(Go.make({}));
    await run.outcome();
    expect(String(failure)).toContain('ask: timeout must be a duration');
    // Nothing was asked.
    for await (const { name } of run.events()) expect(name).not.toBe('yes');
    await app.stop();

    const request = Go.makeBound({}, {});
    const asked = Effect.scoped(
      Effect.flatMap(createEventPlane({ network }), (plane) =>
        plane.publishAndAwait([], request, () => true, { timeout: Number.NaN }),
      ),
    );
    await expect(Effect.runPromise(asked)).rejects.toThrow('publishAndAwait: timeout must be');
  });

  test('for heartbeats and for what is kept', () => {
    const api = network.expose(registerSSEStream());
    expect(() => FetchEndpoint.from(api, { heartbeat: Number.NaN })).toThrow(
      'SSE heartbeat must be a positive duration or Infinity, got NaN',
    );
    expect(() => createInMemoryNetworkStore({ ttl: { minutes: Number.NaN } })).toThrow(
      'ttl must be a positive duration',
    );
  });
});
