import { Effect, Schema as S, Tracer } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AgentFactory } from './agent-factory.js';
import { AgentNetwork } from './agent-network/agent-network.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import { ChannelName } from './agent-network/channel.js';
import { consoleTracer, consoleTracerLayer } from './console-tracer.js';

describe('consoleTracerLayer', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  /** Each logged line without its duration, and its attributes. */
  const lines = () =>
    log.mock.calls.map(([text, attributes]) => [
      String(text).replace(/\d+\.\d\dms/, 'n ms'),
      attributes,
    ]);

  afterEach(() => {
    log.mockClear();
  });

  test('logs each span when it ends, indented by its depth, with its attributes', async () => {
    const inner = Effect.void.pipe(Effect.withSpan('inner', { attributes: { a: 1 } }));
    const failing = Effect.fail('no').pipe(Effect.withSpan('failing'), Effect.ignore);

    await Effect.runPromise(
      inner.pipe(
        Effect.andThen(failing),
        Effect.withSpan('outer'),
        Effect.provide(consoleTracerLayer),
      ),
    );

    expect(lines()).toEqual([
      ['  [trace] inner n ms (ok)', { a: 1 }],
      ['  [trace] failing n ms (error)', ''],
      ['[trace] outer n ms (ok)', ''],
    ]);
  });

  test('a span under one of another process is a root here, in its trace', async () => {
    const parent = Tracer.externalSpan({ spanId: 'span', traceId: 'trace' });

    const span = await Effect.runPromise(
      Effect.gen(function* () {
        const span = yield* Effect.currentSpan;
        span.addLinks([{ span: parent, attributes: {} }]);
        // Events are not logged, nor is a span that ends twice.
        span.event('ignored', 0n);
        return span;
      }).pipe(
        Effect.withSpan('child', { parent, links: [{ span: parent, attributes: {} }] }),
        Effect.withTracer(consoleTracer),
      ),
    );
    span.end(0n, Effect.runSync(Effect.exit(Effect.void)));

    expect(span.traceId).toBe('trace');
    expect(span.links).toHaveLength(2);
    expect(lines()).toEqual([['[trace] child n ms (ok)', '']]);
  });

  test("consoleTracing traces a network's agent invocations", async () => {
    const start = AgentNetworkEvent.of('start', S.Struct({}));
    let invoked = (): void => {};
    const done = new Promise<void>((resolve) => {
      invoked = resolve;
    });
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(
          AgentFactory.run()
            .listensTo([start])
            .logic(async () => {
              setTimeout(invoked, 5);
            })
            .produce({}),
        ).subscribe(mainChannel);
      },
      { consoleTracing: true, logger: { warn: () => {} } },
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const plane = yield* network.run();
        yield* plane.publish(ChannelName('main'), {
          name: 'start',
          meta: { runId: 'r', contextId: 'c' },
          payload: {},
        });
        yield* Effect.promise(() => done);
      }).pipe(Effect.scoped),
    );

    expect(lines().map(([text]) => text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('[trace] agent.invoke n ms (ok)'),
        expect.stringContaining('[trace] agent.listen n ms (ok)'),
      ]),
    );
  });
});
