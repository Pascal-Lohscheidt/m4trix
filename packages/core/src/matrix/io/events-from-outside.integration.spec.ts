import { Effect, Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent, type EventMeta } from '../agent-network/agent-network-event.js';
import type { Envelope } from '../agent-network/event-plane.js';
import type { AskOptions } from '../agent-network/replies.js';
import { AskTimeoutError } from '../agent-network/replies.js';
import type { ReplyTarget } from '../agent-network/run-control.js';
import type { RunHandle } from '../agent-network/run-options.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { ChannelName } from '../identifiers/channel-name.js';
import { InvalidEventError } from '../validation.js';
import {
  defineProxyKind,
  type ProxyExposeContext,
  registerSSEStream,
  type SseProxyHandle,
} from './proxy-consumer.js';

/** What becomes of an event that reaches a network from outside: who takes it, and as what. */

const Hand = AgentNetworkEvent.of('hand', S.Struct({ item: S.String }));
const Go = AgentNetworkEvent.of('go', S.Struct({ item: S.String }));
const Request = AgentNetworkEvent.of('request', S.Struct({ item: S.String }));
const Approved = AgentNetworkEvent.of('approved', S.Struct({ item: S.String, yes: S.Boolean }));
const Listed = AgentNetworkEvent.of('listed', S.Struct({ items: S.Array(S.Number) }));
const Ticked = AgentNetworkEvent.of('ticked', S.Struct({ items: S.Array(S.Number) }), {
  transient: true,
});
const Done = AgentNetworkEvent.of('done', S.Struct({}));

let app: RunningNetwork;
let handle: SseProxyHandle;
let proxy: ProxyExposeContext<never, { channel?: string }>;
/** What `asker` asks with, once each, and what came of them. */
let asks: AskOptions[];
let answers: unknown[];
/** What an agent that listens to `approved`, `listed` and `ticked` gets. */
let heard: Envelope[];
let emitted: () => Array<{ name: string; payload: unknown }>;

beforeEach(async () => {
  asks = [{}];
  answers = [];
  heard = [];
  emitted = () => [];
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const client = createChannel('client').proxy(proxy.sse());
      const agents = [
        Agent.of('hander')
          .listensTo([Hand])
          .emits([Go])
          .logic(async ({ triggerEvent, start }) => {
            await (await start(Go.make(triggerEvent.payload))).outcome();
          }),
        Agent.of('asker')
          .listensTo([Go])
          .emits([Request, Done])
          .logic(async ({ triggerEvent, ask }) => {
            const request = Request.make({ item: triggerEvent.payload.item });
            const asked = asks.map(async (options) => {
              answers.push(await ask(request, Approved, options).catch((error: unknown) => error));
            });
            await Promise.all(asked);
          }),
        Agent.of('listener')
          .listensTo([Approved, Listed, Ticked])
          .logic(async ({ triggerEvent }) => void heard.push(triggerEvent)),
        Agent.of('emitter')
          .listensTo([Request])
          .emits([Listed, Ticked])
          .logic(async ({ emit }) => {
            for (const event of emitted()) emit(event as never);
          }),
      ];
      for (const agent of agents) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel).publishTo(client);
      }
      endsOn(Done);
    },
    { logger: { warn: () => {}, error: () => {} } },
  );
  app = await network.start();
  handle = app.expose(registerSSEStream());
  app.expose(
    defineProxyKind('sse').register({}, (context: typeof proxy) => {
      proxy = context;
      return handle;
    }),
  );
});
afterEach(() => app.stop());

const stored = async ({ runId, contextId }: Pick<EventMeta, 'runId' | 'contextId'>, name: string) =>
  (await app.history({ runId, contextId }).run()).filter((event) => event.name === name);

/** What the agent of `run`, or of one begun in it, asked for an approval with. */
async function requestIn(run: RunHandle): Promise<EventMeta> {
  for await (const event of run.events([Request], { children: true })) return event.meta;
  throw new Error('nobody asked');
}

/** Starts a run whose agent asks for the approval of `item`; what it asked with. */
async function asking(item = 'x'): Promise<{ run: RunHandle; meta: EventMeta }> {
  const run = await app.start(Go.make({ item }));
  return { run, meta: await requestIn(run) };
}

describe.each([
  ['app.reply', () => app.reply],
  ["a handle's reply", () => handle.reply],
] as const)('%s', (_name, method) => {
  const reply = (to: unknown, event = Approved.make({ item: 'x', yes: true })): Promise<boolean> =>
    method()(to as ReplyTarget, event);

  test('is true for the one who answers, and false for whoever comes later', async () => {
    const { run, meta } = await asking();
    const taken = await Promise.all([reply(meta), reply(meta), reply(meta)]);
    expect(taken).toEqual([true, false, false]);
    await vi.waitFor(() => expect(answers).toEqual([{ item: 'x', yes: true }]));
    expect(await reply(meta)).toBe(false);
    expect(await stored(run, 'approved')).toHaveLength(1);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
  });

  test('is false when it answers no ask: nothing is stored, and nobody gets it', async () => {
    const { run, meta } = await asking();
    expect(await reply({ runId: meta.runId })).toBe(false);
    expect(await reply({ ...meta, correlationId: 'another' })).toBe(false);
    expect(await reply(meta, { name: 'listed', payload: { items: [1] } } as never)).toBe(false);
    expect(await stored(run, 'approved')).toEqual([]);
    expect(await stored(run, 'listed')).toEqual([]);

    expect(await reply(meta)).toBe(true);
    await vi.waitFor(() => expect(answers).toEqual([{ item: 'x', yes: true }]));
    await vi.waitFor(() => expect(heard.map(({ name }) => name)).toEqual(['approved']));
  });

  test('is false for an ask that is given up', async () => {
    asks = [{ timeout: '5 millis' }];
    const { run, meta } = await asking();
    await vi.waitFor(() => expect(answers).toEqual([expect.any(AskTimeoutError)]));
    expect(await reply(meta)).toBe(false);
    expect(await stored(run, 'approved')).toEqual([]);
  });

  test('is true for an ask that looks at the event itself', async () => {
    asks = [{ where: ({ payload }) => (payload as { item: string }).item === 'y' }];
    const { run, meta } = await asking();
    expect(await reply({ runId: meta.runId })).toBe(false);
    expect(await reply({ runId: meta.runId }, Approved.make({ item: 'y', yes: true }))).toBe(true);
    await vi.waitFor(() => expect(answers).toEqual([{ item: 'y', yes: true }]));
    expect(await stored(run, 'approved')).toHaveLength(1);
  });

  test('is true for an ask whose where throws: its asker is to hear of that', async () => {
    const wrong = (): never => {
      throw new Error('no such field');
    };
    asks = [{ where: wrong }];
    const { meta } = await asking();
    expect(await reply({ runId: meta.runId })).toBe(true);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(String(answers[0])).toContain('no such field');
    expect(await reply({ runId: meta.runId })).toBe(false);
  });

  test('is true for one of two asks, after the mistake of the other', async () => {
    const wrong = (): never => {
      throw new Error('no such field');
    };
    asks = [{ where: wrong }, { where: () => true }];
    const { meta } = await asking();
    // The second one is on its way when the first is published.
    await vi.waitFor(async () => expect(await stored(meta, 'request')).toHaveLength(2));
    expect(await reply({ runId: meta.runId })).toBe(true);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(answers).toContainEqual({ item: 'x', yes: true });
    expect(answers.map(String).join()).toContain('no such field');
  });

  test('is false for what is no target', async () => {
    const { meta } = await asking();
    for (const to of [undefined, null, 'x', 7, [], {}, { runId: 7 }, { runId: { a: 1 } }]) {
      expect(await reply(to), JSON.stringify(to)).toBe(false);
    }
    expect(await reply({ ...meta, runId: 'unknown' })).toBe(false);
  });

  test('still rejects for an event that does not match its schema, answer or not', async () => {
    const { meta } = await asking();
    const wrong = { name: 'approved', payload: { item: 'x' } } as never;
    await expect(reply(meta, wrong)).rejects.toThrow(InvalidEventError);
    expect(await reply(meta)).toBe(true);
  });
});

describe("a handle's publish", () => {
  test('answers an ask, with the whole meta of what it asked with', async () => {
    const { run, meta } = await asking();
    const target = 'channel';
    expect(await handle.publish(Approved.make({ item: 'x', yes: true }), { target, meta })).toBe(
      true,
    );
    await vi.waitFor(() => expect(answers).toEqual([{ item: 'x', yes: true }]));
    const [answer, ...others] = await stored(run, 'approved');
    expect(others).toEqual([]);
    expect(answer?.meta).toMatchObject({
      correlationId: meta.correlationId,
      causationId: meta.eventId,
    });
    expect(answer?.meta.eventId).not.toBe(meta.eventId);
    expect(answer?.meta.ts).toBeGreaterThanOrEqual(meta.ts as number);
  });

  test('keeps the id of an event that answers none', async () => {
    const { run, meta } = await asking();
    const own = { runId: meta.runId, contextId: meta.contextId, eventId: 'own-id' };
    expect(await handle.publish(Listed.make({ items: [1] }), { meta: own })).toBe(true);
    await vi.waitFor(async () => {
      expect((await stored(run, 'listed')).map((event) => event.meta.eventId)).toEqual(['own-id']);
    });
  });
});

describe("a proxy's publishInbound", () => {
  const inbound = (event: unknown): Promise<boolean> => proxy.publishInbound(event as Envelope);
  const payload = { item: 'x' };
  const meta = { runId: 'r', contextId: 'c' };

  test.each([
    ['nothing', undefined, ''],
    ['a text', 'go', ''],
    ['no name', { meta, payload }, 'name'],
    ['a name that is none', { name: 5, meta, payload }, 'name'],
    ['an empty name', { name: '', meta, payload }, 'name'],
    ['no meta', { name: 'go', payload }, 'meta'],
    ['a meta that is none', { name: 'go', meta: 'r', payload }, 'meta'],
    ['no run', { name: 'go', meta: { contextId: 'c' }, payload }, 'meta.runId'],
    [
      'a run id that is none',
      { name: 'go', meta: { ...meta, runId: { a: 1 } }, payload },
      'meta.runId',
    ],
    [
      'a list as conversation',
      { name: 'go', meta: { ...meta, contextId: ['c'] }, payload },
      'meta.contextId',
    ],
    [
      'a wrong correlation',
      { name: 'go', meta: { ...meta, correlationId: 7 }, payload },
      'meta.correlationId',
    ],
  ])('refuses %s', async (_what, event, path) => {
    const error = await inbound(event).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(InvalidEventError);
    expect((error as InvalidEventError).issues).toEqual([{ path, message: expect.any(String) }]);
    expect(await app.history({ contextId: 'c', runId: 'r' }).run()).toEqual([]);
  });

  test('takes nothing for granted that is not up to a client', async () => {
    const claimed = {
      depth: -1e9,
      ts: 1,
      eventId: 'taken',
      agentId: 'asker',
      principalId: 'eve',
      parentRunId: 'other',
    };
    const event = { name: 'go', meta: { ...meta, causationId: 'before', ...claimed }, payload };
    expect(await inbound(event)).toBe(true);
    await vi.waitFor(async () =>
      expect(await app.history({ ...meta }).run()).toMatchObject([
        { name: 'go' },
        { name: 'request' },
      ]),
    );
    const [first, second] = await app.history({ ...meta }).run();
    expect(first?.meta).toEqual({
      ...meta,
      causationId: 'before',
      depth: 0,
      ts: expect.any(Number),
      eventId: expect.any(String),
    });
    expect(first?.meta.eventId).not.toBe('taken');
    expect(first?.meta.ts).toBeGreaterThan(1);
    expect(second?.meta.depth).toBe(1);
    // It is the client's word also that these are something else.
    expect(await inbound({ ...event, meta: { ...meta, depth: 'deep', ts: null } })).toBe(true);
  });

  test.each([
    ['a run', () => app.start(Go.make({ item: 'x' }))],
    ['one that was begun in another', () => app.start(Hand.make({ item: 'x' }))],
  ])('takes one that answers an ask in %s', async (_what, start) => {
    const { runId, contextId, correlationId } = await requestIn(await start());
    const yes = { item: 'x', yes: true };
    const answer = { name: 'approved', meta: { runId, contextId, correlationId }, payload: yes };
    expect(await inbound(answer)).toBe(true);
    await vi.waitFor(() => expect(answers).toEqual([yes]));
  });

  test('begins no run in the conversation of one that was begun in another', async () => {
    const run = await app.start(Hand.make({ item: 'x' }));
    const { contextId } = await requestIn(run);
    expect(contextId).not.toBe(run.contextId);
    const before = await app.history({ contextId }).context();

    const error = await inbound({ name: 'go', meta: { runId: 'r', contextId }, payload }).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(InvalidEventError);
    expect((error as InvalidEventError).issues).toEqual([
      { path: 'meta.contextId', message: expect.stringContaining('child run') },
    ]);
    expect(await app.history({ contextId }).context()).toEqual(before);
  });
});

describe('an event given as { name, payload }', () => {
  /** What everybody has of the event `name`: the agent, the reader and, if it is kept, the store. */
  async function seen(run: RunHandle, name: string, isStored = true): Promise<unknown[]> {
    await vi.waitFor(() => expect(heard.map((event) => event.name)).toContain(name));
    const all: unknown[] = heard.filter((event) => event.name === name).map((e) => e.payload);
    for await (const event of run.events()) {
      if (event.name !== name) continue;
      all.push(event.payload);
      break;
    }
    if (isStored) all.push(...(await stored(run, name)).map((event) => event.payload));
    return all;
  }

  test.each([
    'listed',
    'ticked',
  ])('is what it was when an agent emitted it, whatever becomes of the object (%s)', async (name) => {
    const items = [1];
    const given = { items };
    let isEmitted = false;
    emitted = () => {
      queueMicrotask(() => {
        items.push(2);
        given.items = [];
        isEmitted = true;
      });
      return [{ name, payload: given }];
    };
    const run = await app.start(Go.make({ item: 'x' }));
    const all = await seen(run, name, name === 'listed');
    expect(isEmitted).toBe(true);
    expect(all.length).toBeGreaterThan(1);
    for (const payload of all) expect(payload).toEqual({ items: [1] });
  });

  test('is what it was when it came from outside', async () => {
    const items = [1];
    const run = await app.start(Go.make({ item: 'x' }));
    const event = { name: 'listed', payload: { items } };
    const meta = { runId: run.runId, contextId: run.contextId };
    const published = [
      handle.publish(event, { meta }),
      Effect.runPromise(app.plane.publish(ChannelName('main'), { ...event, meta })),
    ];
    items.push(2);
    expect(await Promise.all(published)).toEqual([true, true]);
    await vi.waitFor(() => expect(heard).toHaveLength(2));
    for (const payload of await seen(run, 'listed')) expect(payload).toEqual({ items: [1] });
  });

  test('is what it was when a run was started with it', async () => {
    const given = { item: 'x' };
    const starting = app.start({ name: 'go', payload: given });
    given.item = 'y';
    const run = await starting;
    for await (const event of run.events([Request])) {
      expect(event.payload).toEqual({ item: 'x' });
      break;
    }
    expect(await stored(run, 'go')).toMatchObject([{ payload: { item: 'x' } }]);
  });
});
