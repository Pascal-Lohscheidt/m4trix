import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { ChildRunEnded } from '../agent-network/child-run-ended.js';
import type { Envelope, RunMeta } from '../agent-network/event-plane.js';
import { storeKeyOf } from '../agent-network/history.js';
import { RunEndedError } from '../agent-network/run-errors.js';
import {
  isRunEndEnvelope,
  RunLifecycleEvent,
  runEndEnvelope,
} from '../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { onEachWrite } from '../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { pipeSSE } from './adapters/sse-writer.js';
import { sseEventId } from './expose.js';
import { ExposeRunNotFoundError, ExposeValidationError } from './expose-errors.js';
import { registerSSEStream, type SseProxyConsumerOptions } from './proxy-consumer.js';
import type { ExposedStream, ExposeRequest, OnRequestContext } from './types.js';

const Go = AgentNetworkEvent.of('go', S.Struct({ topic: S.String }));
const Research = AgentNetworkEvent.of('research', S.Struct({ topic: S.String }));
const Check = AgentNetworkEvent.of('check', S.Struct({}));
const Checked = AgentNetworkEvent.of('checked', S.Struct({ at: S.Date }));
const Token = AgentNetworkEvent.of('token', S.Struct({ text: S.String }), { transient: true });
const Report = AgentNetworkEvent.of('report', S.Struct({ text: S.String }));
const Noted = AgentNetworkEvent.of('noted', S.Struct({ step: S.Number }));
const Done = AgentNetworkEvent.of('done', S.Struct({ text: S.String }));

const { childStarted, childEnded, completed } = RunLifecycleEvent;

function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/**
 * go -> lead, who runs research (researcher, who runs check) and reports what came of it. Research
 * goes on with the conversation `contextId`, if there is one.
 */
function createNetwork({
  contextId,
  store = createInMemoryNetworkStore(),
  report = gate(),
  ...setup
}: AgentNetworkSetupOptions & {
  contextId?: string;
  /** Until it opens, the researcher does not report. */
  report?: ReturnType<typeof gate>;
} = {}) {
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const client = createChannel('client').proxy(proxy.sse());
      const agents = [
        Agent.of('lead')
          .listensTo([Go])
          .emits([Research, Noted, Done])
          .logic(async ({ triggerEvent, run, emit }) => {
            const { topic } = triggerEvent.payload;
            emit(Noted.make({ step: 1 }));
            const options = { until: Report, ...(contextId && { contextId }) };
            const { text } = await run(Research.make({ topic }), options);
            emit(Noted.make({ step: 2 }));
            emit(Done.make({ text }));
          }),
        Agent.of('researcher')
          .listensTo([Research])
          .emits([Check, Token, Report])
          .logic(async ({ triggerEvent, run, emit }) => {
            const { topic } = triggerEvent.payload;
            await run(Check.make({}), { until: Checked });
            emit(Token.make({ text: topic }));
            await report.wait;
            emit(Report.make({ text: `about ${topic}` }));
          }),
        Agent.of('checker')
          .listensTo([Check])
          .emits([Checked])
          .logic(async ({ emit }) => emit(Checked.make({ at: new Date(0) }))),
      ];
      for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(client);
      endsOn(Done);
    },
    { store, ...setup },
  );
  return { network, store, report };
}

const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

type Host = 'a plane per request' | 'an app';
const HOSTS: Host[] = ['a plane per request', 'an app'];
async function exposeOn(
  host: Host,
  network: ReturnType<typeof createNetwork>['network'],
  options: SseProxyConsumerOptions = {},
) {
  const consumer = registerSSEStream({ triggerEvents: [Go], ...options });
  if (host !== 'an app') return network.expose(consumer);
  const app = await network.start();
  apps.push(app);
  return app.expose(consumer);
}

type Seen = { readonly event: Envelope; readonly id: string | undefined };
/** Reads a stream to its end, or until `isEnough`. */
const reading =
  (seen: Seen[], isEnough: (event: Envelope) => boolean = () => false) =>
  async (stream: ExposedStream): Promise<void> => {
    for await (const event of stream) {
      seen.push({ event, id: stream.idOf?.(event) });
      if (isEnough(event)) return;
    }
  };

const post = (topic: string, runId: string): ExposeRequest => ({
  request: new Request('http://test/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic }),
  }),
  runId,
});
const resume = (lastEventId: string | undefined): ExposeRequest => ({
  request: new Request('http://test/api', { headers: { 'Last-Event-ID': lastEventId ?? '' } }),
});

/** What was seen, by the event each run was begun with: `go: noted`. */
function labelsOf(seen: readonly Seen[]): string[] {
  const begunWith = new Map(
    seen
      .filter(({ event }) => event.name === childStarted)
      .map(({ event }) => event.payload as { runId: string; event: string })
      .map(({ runId, event }) => [runId, event]),
  );
  return seen.map(({ event }) => `${begunWith.get(event.meta.runId) ?? 'go'}: ${event.name}`);
}
const idsOf = (seen: readonly Seen[]) => seen.map(({ event }) => event.meta.eventId);

const WHOLE_TREE = [
  'go: noted',
  `go: ${childStarted}`,
  `research: ${childStarted}`,
  'check: checked',
  `check: ${completed}`,
  `research: ${childEnded}`,
  'research: token',
  'research: report',
  `research: ${completed}`,
  `go: ${childEnded}`,
  'go: noted',
  'go: done',
  `go: ${completed}`,
];

describe('streams of a run that begins runs', () => {
  test('carry one run, and say that others began and ended', async () => {
    const { network, report } = createNetwork();
    report.open();
    const api = await exposeOn('an app', network);
    const seen: Seen[] = [];
    await api.createStream(post('cats', 'r'), reading(seen));

    expect(labelsOf(seen)).toEqual([
      'go: noted',
      `go: ${childStarted}`,
      `go: ${childEnded}`,
      'go: noted',
      'go: done',
      `go: ${completed}`,
    ]);
    expect(seen.every(({ event }) => event.meta.runId === 'r')).toBe(true);
    expect(seen.every(({ id }) => id !== undefined)).toBe(true);
  });

  test.each(
    HOSTS,
  )('do not say what a run in them answered, on whatever channel (%s)', async (host) => {
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
        const client = createChannel('client').proxy(proxy.sse());
        const internal = createChannel('internal');
        registerAgent(
          Agent.of('lead')
            .listensTo([Go])
            .emits([Research, Done])
            .logic(async ({ run, emit }) => {
              await run(Research.make({ topic: 'a secret' }), { until: Report });
              emit(Done.make({ text: 'done' }));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(client);
        registerAgent(
          Agent.of('researcher')
            .listensTo([Research])
            .emits([Report])
            .logic(async ({ emit }) => emit(Report.make({ text: 'a secret' }))),
        )
          .subscribe(mainChannel)
          .publishTo(internal);
        endsOn(Done);
      },
    );
    const api = await exposeOn(host, network, { channel: 'client' });
    const seen: Seen[] = [];
    await api.createStream(post('cats', 'r'), reading(seen));

    const ended = seen.find(({ event }) => event.name === childEnded)?.event.payload;
    expect(ended).toMatchObject({
      status: 'completed',
      result: { name: 'report', meta: { eventId: expect.any(String) } },
    });
    expect(JSON.stringify(seen)).not.toContain('a secret');
  });

  test.each(HOSTS)('with children carry those as well, in their wire form (%s)', async (host) => {
    const { network, report } = createNetwork();
    report.open();
    const api = await exposeOn(host, network, { children: true });
    const seen: Seen[] = [];
    await api.createStream(post('cats', 'r'), reading(seen));

    expect(labelsOf(seen)).toEqual(WHOLE_TREE);
    // Only the run itself has positions to resume after.
    for (const { event, id } of seen) {
      expect(id !== undefined, event.name).toBe(event.meta.runId === 'r');
      expect(event.meta.parentRunId === undefined).toBe(event.meta.runId === 'r');
    }
    expect(seen.find(({ event }) => event.name === 'checked')?.event.payload).toEqual({
      at: '1970-01-01T00:00:00.000Z',
    });
  });

  test.each([
    false,
    true,
  ])('nor does a stream of the channel say more of them (children: %s)', async (children) => {
    const { network, report } = createNetwork();
    report.open();
    const app = await network.start();
    const seen: Seen[] = [];
    const following = app.expose(registerSSEStream({ children })).createStream({}, reading(seen));
    await app.run(Go.make({ topic: 'cats' }), { until: Done, contextId: 'chat' });
    await app.stop();
    await following;

    expect(labelsOf(seen)).toEqual(
      WHOLE_TREE.filter((label) => children || label.startsWith('go: ')),
    );
    const started = seen.find(({ event }) => event.name === childStarted)?.event.payload;
    expect('contextId' in (started as object)).toBe(children);
    // No run is what it is about, so there is none to go on with.
    expect(seen.every(({ id }) => id === undefined)).toBe(true);
  });

  test('do not mix with those of other runs of the app', async () => {
    const { network, report } = createNetwork();
    const api = await exposeOn('an app', network, { children: true });
    const both = ['cats', 'dogs'].map((topic) => ({ topic, seen: [] as Seen[] }));
    const streams = both.map(({ topic, seen }) =>
      api.createStream(post(topic, topic), reading(seen)),
    );
    await vi.waitFor(() => {
      for (const { seen } of both) expect(labelsOf(seen)).toContain('research: token');
    });
    report.open();
    await Promise.all(streams);

    for (const { topic, seen } of both) {
      expect(labelsOf(seen)).toEqual(WHOLE_TREE);
      expect(seen.at(-3)?.event.meta.runId).toBe(topic);
      expect(seen.at(-2)?.event.payload).toEqual({ text: `about ${topic}` });
    }
  });

  test.each([
    true,
    false,
  ])('nor with what came before their run (children: %s)', async (children) => {
    const { network, report } = createNetwork();
    report.open();
    const app = await network.start();
    apps.push(app);
    const api = app.expose(
      registerSSEStream({
        children,
        triggerEvents: [Go],
        // Another run comes and goes while the request is still being looked at.
        onRequest: async ({ emitStartEvent }) => {
          await app.run(Go.make({ topic: 'dogs' }), { until: Done });
          emitStartEvent({ runId: 'r', contextId: 'c', event: Go.make({ topic: 'cats' }) });
        },
      }),
    );
    const seen: Seen[] = [];
    await api.createStream(post('cats', 'r'), reading(seen));

    const own = WHOLE_TREE.filter((label) => label.startsWith('go: '));
    expect(labelsOf(seen)).toEqual(children ? WHOLE_TREE : own);
  });

  test.each([
    ['events', { events: [Report, Done] }],
    ['names', { names: ['report', 'done'] }],
  ])('only carry the `%s` asked for, and always the end of the run itself', async (_what, only) => {
    const { network, report } = createNetwork();
    report.open();
    const api = await exposeOn('an app', network, { children: true, ...only });
    const seen: Seen[] = [];
    await api.createStream(post('cats', 'r'), reading(seen));

    expect(seen.map(({ event }) => event.name)).toEqual(['report', 'done', completed]);
  });

  test('can tell how the child runs ended, and leave out that they began', async () => {
    const { network, report } = createNetwork();
    report.open();
    const api = await exposeOn('an app', network, { events: [ChildRunEnded, Done] });
    const seen: Seen[] = [];
    await api.createStream(post('cats', 'r'), reading(seen));

    expect(seen.map(({ event }) => event.name)).toEqual([ChildRunEnded.name, 'done', completed]);
  });
});

describe('a resumed stream with children', () => {
  test.each([
    ...HOSTS,
    'an app in another process' as const,
  ])('goes on where the run was, and repeats those still going on (%s)', async (host) => {
    const isElsewhere = host === 'an app in another process';
    const options = {
      ...({ name: 'app', lease: '500 millis' } as const),
      ...{ store: createInMemoryNetworkStore({ durable: isElsewhere }), report: gate() },
    };
    const { network, report } = createNetwork(options);
    const api = await exposeOn(isElsewhere ? 'an app' : host, network, { children: true });
    const { createStream: goOn } = isElsewhere
      ? await exposeOn('an app', createNetwork(options).network, { children: true })
      : api;
    const before: Seen[] = [];
    await Promise.all([
      api.createStream(
        post('cats', 'r'),
        reading(before, ({ name }) => name === 'token'),
      ),
      (async () => {
        await vi.waitFor(() => expect(labelsOf(before)).toContain('research: token'));
        const last = [...before].reverse().find(({ id }) => id !== undefined);
        expect(last?.event.name).toBe(childStarted);
        const after: Seen[] = [];
        const resumed = goOn(resume(last?.id), reading(after));
        await vi.waitFor(() => expect(after.length).toBeGreaterThanOrEqual(4));
        report.open();
        await resumed;

        // The child from its beginning (its transient events are gone), with the one it began.
        const all = [...before, ...after];
        expect(labelsOf(all).slice(before.length)).toEqual([
          `research: ${childStarted}`,
          'check: checked',
          `check: ${completed}`,
          `research: ${childEnded}`,
          ...WHOLE_TREE.slice(WHOLE_TREE.indexOf('research: report')),
        ]);
        // Told once: every event of the run itself. The others are told by their id.
        const own = idsOf(all.filter(({ event }) => event.meta.runId === 'r'));
        expect(new Set(own).size).toBe(own.length);
        expect(new Set(idsOf(all)).size).toBe(WHOLE_TREE.length);
      })(),
    ]);
  });

  test('of a run that is over reads all from the store', async () => {
    const { network, report } = createNetwork();
    report.open();
    const seen: Seen[] = [];
    const options = { children: true };
    await (await exposeOn('an app', network, options)).createStream(
      post('cats', 'r'),
      reading(seen),
    );

    const elsewhere = await exposeOn('a plane per request', network, options);
    const from = async (label: string): Promise<string[]> => {
      const position = seen[labelsOf(seen).indexOf(label)];
      const after: Seen[] = [];
      await elsewhere.createStream(resume(position?.id), reading(after));
      expect(
        after.every(({ event, id }) => (id !== undefined) === (event.meta.runId === 'r')),
      ).toBe(true);
      return labelsOf([...seen, ...after]).slice(seen.length);
    };
    const durable = WHOLE_TREE.filter((label) => label !== 'research: token');
    expect(await from('go: noted')).toEqual(durable.slice(1));
    // One that was over at the position has been told.
    expect(await from(`go: ${childEnded}`)).toEqual(['go: noted', 'go: done', `go: ${completed}`]);
    expect(await from(`go: ${completed}`)).toEqual([`go: ${completed}`]);
  });

  test('without the option carries the run alone', async () => {
    const { network, report } = createNetwork();
    report.open();
    const seen: Seen[] = [];
    const api = await exposeOn('an app', network);
    await api.createStream(post('cats', 'r'), reading(seen));
    const after: Seen[] = [];
    await api.createStream(resume(seen[0]?.id), reading(after));

    expect(idsOf(after)).toEqual(idsOf(seen).slice(1));
  });
});

describe('the conversation of a run that was begun in another one', () => {
  const isAboutChild = ({ event }: Seen): boolean =>
    event.name === childStarted || event.name === childEnded;

  test.each(HOSTS)('is named only to a client that gets its events (%s)', async (host) => {
    const { network, report } = createNetwork();
    report.open();
    const seenBy = async (children: boolean): Promise<Seen[]> => {
      const api = await exposeOn(host, network, { children });
      const seen: Seen[] = [];
      await api.createStream(post('cats', `r-${children}`), reading(seen));
      await api.createStream(resume(seen[0]?.id), reading(seen));
      return seen;
    };

    const told = (await seenBy(false)).filter(isAboutChild);
    expect(told.map(({ event }) => event.payload)).toMatchObject(
      [{}, { status: 'completed' }, {}, { status: 'completed' }].map((ended) => ({
        runId: expect.any(String),
        event: 'research',
        agentId: 'lead',
        ...ended,
      })),
    );
    for (const { event } of told) expect(event.payload).not.toHaveProperty('contextId');

    const all = await seenBy(true);
    const contextOf = new Map(all.map(({ event: { meta } }) => [meta.runId, meta.contextId]));
    const named = all.filter(isAboutChild).map(({ event }) => event.payload as RunMeta);
    expect(named).toHaveLength(8);
    for (const { runId, contextId } of named) expect(contextId).toBe(contextOf.get(runId));
  });

  test.each([
    ['its request', (contextId: string) => ({ request: { contextId } })],
    [
      'setContextId',
      (contextId: string) => ({
        onRequest: ({ setContextId, emitStartEvent }: OnRequestContext) => {
          setContextId(contextId);
          emitStartEvent({ event: Go.make({ topic: 'dogs' }) });
        },
      }),
    ],
    [
      'emitStartEvent',
      (contextId: string) => ({
        onRequest: ({ emitStartEvent }: OnRequestContext) =>
          emitStartEvent({ contextId, event: Go.make({ topic: 'dogs' }) }),
      }),
    ],
  ])('takes no run of a client, named by %s', async (_by, naming) => {
    const { network, store, report } = createNetwork();
    report.open();
    const seen: Seen[] = [];
    await (await exposeOn('an app', network, { children: true })).createStream(
      post('cats', 'r'),
      reading(seen),
    );
    const { contextId } = seen.find(isAboutChild)?.event.payload as RunMeta;
    const { events } = await store.readContext(storeKeyOf({ contextId }));
    expect(events.length).toBeGreaterThan(0);

    const { request, ...options } = { request: {}, ...naming(contextId) };
    for (const host of HOSTS) {
      const api = await exposeOn(host, network, options);
      const refused = await api
        .createStream({ ...post('dogs', 'another'), ...request }, async () => {})
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ExposeValidationError);
      expect(refused).toMatchObject({
        issues: [{ path: 'contextId', message: expect.stringContaining('child run') }],
      });
    }
    expect(await store.readContext(storeKeyOf({ contextId }))).toMatchObject({ events });
  });

  test.each(
    HOSTS.flatMap((host) => [
      { host, contextId: undefined },
      { host, contextId: 'one of its own' },
    ]),
  )('has no position to go on from ($host, $contextId)', async ({ host, contextId }) => {
    const { network, store, report } = createNetwork({ contextId });
    const api = await exposeOn(host, network, { children: true });
    const seen: Seen[] = [];
    const stream = api.createStream(post('cats', 'r'), reading(seen));
    await vi.waitFor(() => expect(labelsOf(seen)).toContain('research: token'));

    const child = seen.find(isAboutChild)?.event.payload as RunMeta;
    if (contextId) expect(child.contextId).toBe(contextId);
    const expectNone = async (): Promise<number> => {
      const events = await store.readRun(storeKeyOf(child), child.runId);
      for (const { meta } of events) {
        const resumed = api.createStream(resume(sseEventId(meta)), async () => {});
        await expect(resumed).rejects.toThrow(ExposeRunNotFoundError);
      }
      return events.length;
    };
    const whileItGoesOn = await expectNone();
    expect(whileItGoesOn).toBeGreaterThan(0);
    report.open();
    await stream;
    expect(await expectNone()).toBeGreaterThan(whileItGoesOn);
  });
});

describe('a client that comes back while the end of the run is being stored', () => {
  test.each(HOSTS)('gets all that comes before it, and the end (%s)', async (host) => {
    // Every event of the runtime takes its time, so the ends of both runs are on their way for long.
    const store = onEachWrite(createInMemoryNetworkStore(), async ({ name }, goOn) => {
      if (name.startsWith('m4trix:')) await new Promise((stored) => setTimeout(stored, 30));
      await goOn();
    });
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
        const client = createChannel('client').proxy(proxy.sse());
        const agents = [
          Agent.of('lead')
            .listensTo([Go])
            .emits([Research, Done])
            .logic(async ({ start, emit }) => {
              await start(Research.make({ topic: 'on its own' }));
              emit(Done.make({ text: 'not waiting for it' }));
            }),
          Agent.of('researcher')
            .listensTo([Research])
            .logic(async ({ signal }) => {
              await new Promise((ended) => signal.addEventListener('abort', ended));
            }),
        ];
        for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(client);
        endsOn(Done);
      },
      { store: store },
    );
    const api = await exposeOn(host, network, { children: true });
    const [seen, seenThen]: [Seen[], Seen[]] = [[], []];
    const isAnswer = ({ name }: Envelope): boolean => name === 'done';
    const first = api.createStream(post('x', 'r'), reading(seen, isAnswer));
    await vi.waitFor(() => expect(seen.at(-1)?.event.name).toBe('done'));
    await api.createStream(resume(seen.at(-1)?.id), reading(seenThen));
    await first;

    expect(labelsOf([...seen, ...seenThen]).slice(-4)).toEqual([
      'go: done',
      `research: ${RunLifecycleEvent.cancelled}`,
      `go: ${childEnded}`,
      `go: ${completed}`,
    ]);
  });
});

describe('SSE of a run and those begun in it', () => {
  const logger = { warn: vi.fn(), error: vi.fn() };
  const meta = { runId: 'r', contextId: 'c' };
  const childMeta = { runId: 'child', contextId: 'cc', parentRunId: 'r' };
  const endOf = (of: typeof meta) =>
    runEndEnvelope(of, { status: 'completed', payload: {} } as Parameters<
      typeof runEndEnvelope
    >[1]);

  /** The events written for a stream of `events` that fails after them. */
  const written = async (events: readonly Envelope[]): Promise<Envelope[]> => {
    const chunks: string[] = [];
    const stream: ExposedStream = {
      runId: 'r',
      async *[Symbol.asyncIterator]() {
        yield* events;
        throw new Error('broken');
      },
    };
    await pipeSSE(stream, async (text) => void chunks.push(text), {
      heartbeatMs: undefined,
      logger,
      meta,
    });
    return chunks
      .filter((chunk) => chunk.includes('data: '))
      .map((chunk) => JSON.parse(chunk.slice(chunk.indexOf('data: ') + 6)) as Envelope);
  };

  test('that breaks after the end of a child still says how the run itself ended', async () => {
    const events = await written([endOf(childMeta)]);
    expect(events.map(({ name, meta: { runId } }) => [name, runId])).toEqual([
      [completed, 'child'],
      [RunLifecycleEvent.failed, 'r'],
    ]);
  });

  test('that breaks after the end of the run says nothing more', async () => {
    const events = await written([endOf(meta)]);
    expect(events.filter(isRunEndEnvelope)).toHaveLength(1);
  });
});

describe('runs begun in a request with a plane of its own', () => {
  test('have the timeouts of the endpoint', async () => {
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
        const client = createChannel('client').proxy(proxy.sse());
        registerAgent(
          Agent.of('lead')
            .listensTo([Go])
            .emits([Research, Done])
            .logic(async ({ run, emit }) => {
              const error = await run(Research.make({ topic: 'x' }), { until: Report }).then(
                () => undefined,
                (failure: unknown) => failure,
              );
              const outcome = error instanceof RunEndedError ? error.outcome : undefined;
              const kind = outcome?.status === 'failed' ? outcome.payload.error.kind : 'other';
              emit(Done.make({ text: kind }));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(client);
        registerAgent(
          Agent.of('silent')
            .listensTo([Research])
            .logic(async () => {}),
        ).subscribe(mainChannel);
        endsOn(Done);
      },
    );
    const api = network.expose(registerSSEStream({ triggerEvents: [Go], idleTimeout: 30 }));
    const seen: Seen[] = [];
    await api.createStream(post('cats', 'r'), reading(seen));

    expect(seen.find(({ event }) => event.name === 'done')?.event.payload).toEqual({
      text: 'idle-timeout',
    });
  });

  test('may take as long as the endpoint says', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const network = AgentNetwork.setup(
        ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
          const client = createChannel('client').proxy(proxy.sse());
          const agents = [
            Agent.of('lead')
              .listensTo([Go])
              .emits([Research, Done])
              .logic(async ({ run, emit }) => {
                const { text } = await run(Research.make({ topic: 'x' }), { until: Report });
                emit(Done.make({ text }));
              }),
            Agent.of('slow')
              .listensTo([Research])
              .emits([Report])
              .logic(async ({ emit }) => {
                await new Promise((resolve) => setTimeout(resolve, 11 * 60_000));
                emit(Report.make({ text: 'at last' }));
              }),
          ];
          for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(client);
          endsOn(Done);
        },
      );
      const api = network.expose(registerSSEStream({ triggerEvents: [Go], maxDuration: '1 hour' }));
      const seen: Seen[] = [];
      const read = api.createStream(post('cats', 'r'), reading(seen));
      const names = () => seen.map(({ event }) => event.name);
      await vi.waitFor(() => expect(names()).toContain(childStarted));
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      await read;

      expect(names().slice(-2)).toEqual(['done', completed]);
    } finally {
      vi.useRealTimers();
    }
  });
});
