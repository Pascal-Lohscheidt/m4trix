import { Schema as S } from 'effect';
import { afterEach, describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream, type SseProxyConsumerOptions } from '../io/proxy-consumer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { RunEndedError } from './run-errors.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import type { ChildRunOptions, StartRunOptions } from './run-options.js';

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Work = AgentNetworkEvent.of('work', S.Struct({ how: S.String }));
const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
const Worked = AgentNetworkEvent.of('worked', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({ end: S.String }));

const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** A lead that runs `how` with `options`, and reports how that ended. */
function networkFor(how: string, options: ChildRunOptions) {
  return AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    endsOn(Done);
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(
      Agent.of('lead')
        .listensTo([Go])
        .emits([Work, Done])
        .logic(async ({ run, emit }) => {
          const end = await run(Work.make({ how }), { ...options, until: Worked }).then(
            () => 'answered',
            (error: unknown) => {
              const outcome = error instanceof RunEndedError ? error.outcome : undefined;
              if (outcome?.status !== 'failed') throw error;
              const reason = outcome.payload.error;
              return reason.kind === 'limit-exceeded'
                ? `${reason.limit} ${reason.max}`
                : reason.message;
            },
          );
          emit(Done.make({ end }));
        }),
    )
      .subscribe(mainChannel)
      .publishTo(client);
    registerAgent(
      Agent.of('worker')
        .listensTo([Work, Step])
        .emits([Work, Step, Worked])
        .logic(async ({ triggerEvent, run, emit }) => {
          if (triggerEvent.name === 'step') {
            emit(Step.make({ n: triggerEvent.payload.n + 1 }));
            return;
          }
          switch (triggerEvent.payload.how) {
            case 'deep':
              return emit(Step.make({ n: 0 }));
            case 'much':
              for (let n = 0; n < 50; n++) emit(Step.make({ n }));
              return;
            case 'long':
              await new Promise((resolve) => setTimeout(resolve, 60));
              return emit(Worked.make({}));
            case 'silent':
              return;
            // One further down.
            default:
              await run(Work.make({ how: triggerEvent.payload.how.slice('nested '.length) }), {
                until: Worked,
              });
              emit(Worked.make({}));
          }
        }),
    )
      .subscribe(mainChannel)
      .publishTo(mainChannel);
  });
}

type Given = {
  readonly app?: NetworkStartOptions<never>;
  readonly run?: Partial<StartRunOptions>;
  readonly child?: ChildRunOptions;
};
/** How a run begun in another ends that does `how`. */
async function endOf(how: string, { app: appOptions, run, child = {} }: Given): Promise<string> {
  const app = await networkFor(how, child).start(appOptions);
  apps.push(app);
  return (await app.run(Go.make({}), { ...run, until: Done })).end;
}

describe('a run begun in another', () => {
  test.each<[string, string, Given, string]>([
    ['has its limits', 'much', { run: { maxEvents: 9 } }, 'events 9'],
    [
      'rather than those of the app',
      'much',
      { app: { maxEvents: 4 }, run: { maxEvents: 9 } },
      'events 9',
    ],
    ['or fewer', 'much', { run: { maxEvents: 9 }, child: { maxEvents: 5 } }, 'events 5'],
    ['or more', 'much', { run: { maxEvents: 9 }, child: { maxEvents: 20 } }, 'events 20'],
    [
      'undefined is none',
      'much',
      { run: { maxEvents: 9 }, child: { maxEvents: undefined } },
      'events 9',
    ],
    ['counts its steps from the outermost start', 'deep', { run: { maxDepth: 6 } }, 'depth 6'],
    ['so it gets no deeper', 'deep', { run: { maxDepth: 6 }, child: { maxDepth: 40 } }, 'depth 6'],
    ['only less deep', 'deep', { run: { maxDepth: 6 }, child: { maxDepth: 4 } }, 'depth 4'],
  ])('%s', async (_, how, given, end) => {
    expect(await endOf(how, given)).toBe(end);
  });

  test('as does one begun in that', async () => {
    expect(await endOf('nested much', { run: { maxEvents: 9 } })).toMatch('maxEvents limit of 9');
    expect(await endOf('nested much', { child: { maxEvents: 7 } })).toMatch('maxEvents limit of 7');
  });

  test('one that runs itself comes to an end where the first was told to', async () => {
    let runs = 0;
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('itself')
          .listensTo([Work])
          .emits([Work])
          .logic(async ({ run }) => {
            runs++;
            await run(Work.make({ how: 'again' }), { until: Worked });
          }),
      ).subscribe(mainChannel);
    });
    const app = await network.start();
    apps.push(app);
    const run = await app.start(Work.make({ how: 'first' }), { maxDepth: 3 });

    expect((await run.outcome()).status).toBe('failed');
    expect(runs).toBe(4);
  });

  test('has its maxDuration, unless it is given one', async () => {
    const app = { maxDuration: 25 };
    expect(await endOf('long', { app, run: { maxDuration: '10 seconds' } })).toBe('answered');
    expect(await endOf('nested long', { app, run: { maxDuration: '10 seconds' } })).toBe(
      'answered',
    );
    expect(
      await endOf('long', { app, run: { maxDuration: '10 seconds' }, child: { maxDuration: 20 } }),
    ).toBe('Run exceeded its maximum duration of 20ms');
  });

  test('has the idleTimeout of the app, not that of the run', async () => {
    const given = { app: { idleTimeout: 20 }, run: { idleTimeout: '10 seconds' } } as const;
    expect(await endOf('silent', given)).toMatch(/^Nothing was left to do in the run for 20ms/);
  });

  test('in a request has what holds for that', async () => {
    /** How the run of a request ends that is exposed with `options`. */
    const endOn = async (
      exposed: Pick<RunningNetwork, 'expose'>,
      options: SseProxyConsumerOptions,
    ): Promise<unknown> => {
      const api = exposed.expose(registerSSEStream({ triggerEvents: [Go], ...options }));
      const request = new Request('http://test/api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      let done: unknown;
      await api.createStream({ request }, async (stream) => {
        for await (const { name, payload } of stream) {
          if (name === 'done') done = payload;
        }
      });
      return done;
    };
    const much = networkFor('much', {});
    const long = networkFor('long', {});
    const busy = await much.start();
    const hasty = await long.start({ maxDuration: 25 });
    apps.push(busy, hasty);

    for (const exposed of [much, busy]) {
      expect(await endOn(exposed, { maxEvents: 9 })).toEqual({ end: 'events 9' });
    }
    for (const exposed of [long, hasty]) {
      expect(await endOn(exposed, { maxDuration: '10 seconds' })).toEqual({ end: 'answered' });
    }
  });
});
