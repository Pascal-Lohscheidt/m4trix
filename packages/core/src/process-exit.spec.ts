// @vitest-environment node
/**
 * What a network does to the process it runs in: a script that ran a network to its end exits by
 * itself (nothing the network started keeps it alive), and it stays up while a run is open. Each
 * script is bundled from the sources and runs in a Node process of its own.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { killScripts, startScript } from './script.spec-helper.js';

/** `asked` with 1 is answered; with 0 the agent waits until its run ends. */
const NETWORK = `
  import { Effect, Schema as S } from 'effect';
  import {
    Agent, AgentNetwork, AgentNetworkEvent, ChannelName, createInMemoryNetworkStore, FetchEndpoint,
    registerSSEStream, Tool,
  } from './index.js';

  const Asked = AgentNetworkEvent.of('asked', S.Struct({ n: S.Number }));
  const Answered = AgentNetworkEvent.of('answered', S.Struct({ n: S.Number }));
  const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(
      Agent.of('answerer').listensTo([Asked]).emits([Answered])
        .logic(async ({ triggerEvent, emit, signal }) => {
          if (triggerEvent.payload.n === 1) return emit(Answered.make({ n: 1 }));
          await new Promise((resolve) => signal.addEventListener('abort', resolve));
        }),
    ).subscribe(mainChannel).publishTo(client);
    endsOn(Answered);
  });
  const endpoint = (options) => {
    const api = network.expose(registerSSEStream({ triggerEvents: [Asked], ...options }));
    const handler = FetchEndpoint.from(api, {
      heartbeat: Infinity,
      requestToContextId: () => 'c',
      requestToRunId: () => 'r',
    }).handler();
    const ask = async (n) => {
      const url = 'http://t/?payload=' + encodeURIComponent(JSON.stringify({ n }));
      const text = await (await handler(new Request(url))).text();
      return text.match(/^event: .*$/gm).join();
    };
    return { api, ask };
  };
`;

afterEach(killScripts);

/** The example at the top of the docs, as readers copy it (see `quick-start.spec.ts`). */
const QUICK_START = `
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: \`You asked: \${triggerEvent.payload.text}\` }));
  });

const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
});

const app = await network.start();
const { text } = await app.run(Question.make({ text: 'Hi' }), { until: Answer });
await app.stop();
`;

/** `startScript`, for a script that uses the network above. */
const startWithNetwork = (script: string) => startScript(`${NETWORK}\n${script}`);

describe('the process of a network', () => {
  test('the first example of the docs runs as a script, and exits', async () => {
    const { exited, output } = await startScript(`${QUICK_START}\nconsole.log(text);`);

    expect(await exited).toBe(0);
    expect(output()).toBe('You asked: Hi\n');
  });

  test('exits by itself once an app that ran and streamed was stopped', async () => {
    const { exited, output } = await startWithNetwork(`
      const hour = '1 hour';
      const app = await network.start({ idleTimeout: hour, maxDuration: hour });
      const run = await app.start(Asked.make({ n: 1 }));
      for await (const event of run.events()) console.log(event.name);
      console.log((await app.run(Asked.make({ n: 1 }), { until: Answered })).n);

      const api = app.expose(registerSSEStream({ triggerEvents: [Asked], reconnectWindow: hour }));
      const url = 'http://t/?payload=' + encodeURIComponent('{"n":0}');
      const response = await FetchEndpoint.from(api).handler()(new Request(url));
      const streamed = response.text();
      const left = await app.start(Asked.make({ n: 0 }));
      left.outcome().then(({ status, payload }) => console.log(status, payload.reason));

      await app.stop({ drain: '50 millis' });
      console.log((await streamed).match(/^event: .*$/gm).join());
    `);

    expect(await exited).toBe(0);
    expect(output().split('\n')).toEqual([
      'asked',
      'answered',
      'm4trix:run.completed',
      '1',
      'cancelled shutdown',
      'event: m4trix:run.cancelled',
      '',
    ]);
  });

  test('stays up for an app that was not stopped only while its runs go on', async () => {
    const { exited, output } = await startWithNetwork(`
      const app = await network.start();
      await app.run(Asked.make({ n: 1 }), { until: Answered });
      console.log('done');
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('done\n');
  });

  test('exits by itself also when its store has to hear that it is there while runs go on', async () => {
    const { exited, output } = await startWithNetwork(`
      const shared = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('a').listensTo([Asked]).emits([Answered]).logic(async ({ emit }) => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            emit(Answered.make({ n: 1 }));
          }),
        ).subscribe(mainChannel).publishTo(mainChannel);
      }, { store: createInMemoryNetworkStore({ durable: true }), name: 'shared', lease: 100 });
      const app = await shared.start();
      const ask = () => app.run(Asked.make({ n: 1 }), { contextId: 'c', until: Answered });
      console.log((await Promise.all([ask(), ask()])).length);
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('2\n');
  });

  test('exits by itself once a run on a plane has ended', async () => {
    const { exited, output } = await startWithNetwork(`
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const { plane } = yield* network.startScoped();
        const meta = { runId: 'r', contextId: 'c' };
        yield* plane.publish(ChannelName('main'), Asked.makeBound(meta, { n: 1 }));
        const outcome = yield* plane.awaitRunEnd('r');
        console.log(outcome.status);
      })));
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('completed\n');
  });

  test('exits by itself once an endpoint has answered, whatever its time limits', async () => {
    const { exited, output } = await startWithNetwork(`
      const hour = { maxDuration: '1 hour', idleTimeout: '1 hour', reconnectWindow: '1 hour' };
      console.log(await endpoint(hour).ask(1));
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('event: answered,event: m4trix:run.completed\n');
  });

  /** One that never answers when it is asked to keep the event `asked`. */
  const SILENT_STORE = `
    const inner = createInMemoryNetworkStore();
    let ask;
    const isAsked = new Promise((resolve) => { ask = resolve; });
    const open = (run) => {
      if (run.start?.name !== 'asked') return inner.runs.open(run);
      ask();
      return new Promise(() => {});
    };
    const store = { ...inner, runs: { ...inner.runs, open } };
    const silent = (storeTimeout) =>
      AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(Agent.of('a').listensTo([Asked]).emits([Answered]).logic(async () => {}))
          .subscribe(mainChannel).publishTo(mainChannel);
      }, { store, storeTimeout }).start();
  `;

  test('exits by itself after app.stop(), also when the store does not answer', async () => {
    const { exited, output } = await startWithNetwork(`${SILENT_STORE}
      const app = await silent('1 hour');
      void app.start(Asked.make({ n: 1 }), { runId: 'r' });
      await isAsked;
      await app.stop();
      console.log('stopped');
    `);

    expect(await exited).toBe(0);
    // Not after an hour, which the network would have waited for an answer.
    expect(output()).toBe(
      '[m4trix] stopped before the store had answered: it may lack the last events of some runs ' +
        "{ runIds: [ 'r' ] }\nstopped\n",
    );
  }, 20_000);

  test('stays up until a run has failed because the store does not answer', async () => {
    const { exited, output } = await startWithNetwork(`${SILENT_STORE}
      const app = await silent('100 millis');
      const failed = await app.run(Asked.make({ n: 1 }), { until: Answered }).catch((e) => e);
      console.log(failed.name, failed.outcome.payload.error.kind);
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('RunEndedError store-error\n');
  });

  test('exits by itself after app.stop(), also when a tool goes on that has a timeout', async () => {
    const { exited, output } = await startWithNetwork(`
      const slow = Tool.of({ name: 'slow', description: 'Never returns' })
        .timeout('1 hour')
        .define(() => new Promise(() => {}));
      const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('a').listensTo([Asked]).emits([Answered]).tools(slow)
            .logic(async ({ tools }) => {
              const call = tools.get(slow).execute({});
              console.log('at work');
              await call;
            }),
        ).subscribe(mainChannel).publishTo(mainChannel);
      }).start();
      const run = await app.start(Asked.make({ n: 1 }));
      await app.stop({ drain: '50 millis' });
      console.log((await run.outcome()).status);
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('at work\ncancelled\n');
  });

  test('stays up while a run without time limits is open, and exits once it is cancelled', async () => {
    const { child, exited, output } = await startWithNetwork(`
      const { api, ask } = endpoint({ maxDuration: Infinity, idleTimeout: Infinity });
      const answer = ask(0);
      process.on('SIGTERM', () => api.cancel('r'));
      console.log('open');
      console.log(await answer);
    `);
    await expect.poll(output, { timeout: 4_000 }).toBe('open\n');

    const stillUp = await Promise.race([
      exited.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), 300)),
    ]);
    expect(stillUp).toBe(true);

    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(output()).toBe('open\nevent: m4trix:run.cancelled\n');
  });
});
