import { Effect, Redacted, Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ConfiguredChannel } from './channel.js';
import { triggerOf } from './child-ended.js';
import type { Envelope } from './envelope.js';
import { createEventPlane, type EventPlane } from './event-plane.js';
import { type BeginRun, internalsOf } from './plane-internals.js';
import { type RunData, runDataOf } from './run-data.js';
import { ConversationDeletedError } from './run-errors.js';
import { resolveRunLimits } from './run-lifecycle.js';
import type { StartRequest } from './run-messages.js';
import type { RunningRun } from './run-registry.js';
import { createSentStarts, startRequestOf } from './sent-starts.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger } from './stores/run-ledger.js';

/** How the runs that are begun go on is in `steer-elsewhere` and `reports-elsewhere`. */

const Say = AgentNetworkEvent.of('say', S.Struct({ at: S.Date }));
const Tell = AgentNetworkEvent.of('tell', S.Struct({ secret: S.Redacted(S.String) }), {
  transient: true,
});
const listener = Agent.of('listener')
  .listensTo([Say, Tell])
  .logic(() => {});
const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(listener).subscribe(mainChannel);
});
const at = new Date('2027-01-01T00:00:00.000Z');
const said = (runId = 'r'): Envelope => ({
  name: 'say',
  meta: { runId, contextId: 'chat', eventId: `${runId}-start` },
  payload: { at },
});
const dataOf = (event: Envelope, principalId?: string): RunData =>
  runDataOf({
    ...{ event, principalId, begun: undefined, agents: [], until: undefined, timeouts: {} },
    limits: resolveRunLimits(),
  });

let plane: EventPlane;
const store = createInMemoryNetworkStore({ durable: true });
const runs = store.runs as RunLedger;
beforeEach(() => {
  plane = Effect.runSync(createEventPlane({ network, store }));
});
afterEach(() => Effect.runPromise(plane.shutdown));

/** `event` as it is sent, as JSON. */
const sent = (event = said(), more: Partial<StartRequest> = {}): StartRequest => {
  const request = startRequestOf(
    { event, channels: ['main'], data: dataOf(event), isAwaited: false },
    internalsOf(plane).payloads,
  );
  return { ...JSON.parse(JSON.stringify(request)), ...more };
};

function setUp() {
  const begun: Array<Parameters<BeginRun>> = [];
  const begin: BeginRun = (...args) => {
    begun.push(args);
    return Effect.succeed(true);
  };
  const works: Array<Promise<unknown>> = [];
  const own = {
    network,
    store: { readRun: vi.fn(async (): Promise<StoredEvent[]> => []) },
    registry: {
      find: vi.fn((): RunningRun | undefined => undefined),
      startedWith: vi.fn((): RunningRun | undefined => undefined),
      whereTo: vi.fn((): ReturnType<ReturnType<typeof network.getRunRegistry>['whereTo']> => {
        return undefined;
      }),
    },
    internals: vi.fn(() => internalsOf(plane)),
    beginRun: vi.fn((): BeginRun | undefined => begin),
    stayFor: (work: Promise<unknown>) => void works.push(work),
    publish: vi.fn(() => Effect.succeed(true)),
    logger: { warn: vi.fn() },
  };
  const starts = createSentStarts(own);
  const decided = vi.fn();
  return {
    ...{ own, begun, starts, decided, works },
    begin: async (request: StartRequest) => {
      starts.begin(request, 'taker', decided);
      await works.at(-1);
    },
  };
}
const running = { run: {}, meta: { runId: 'other', contextId: 'chat' } } as RunningRun;

describe('an event that is sent to the run of another process', () => {
  it('is JSON on its way, and what it was when it is there', async () => {
    const { begin, begun, own } = setUp();
    const request = sent(said(), { idempotencyKey: 'once' });
    expect(request).toEqual({
      ...{ version: 1, kind: 'start', channels: ['main'], idempotencyKey: 'once' },
      event: { name: 'say', meta: said().meta, payload: { at: at.toISOString() } },
      data: dataOf(said()),
    });
    await begin(request);
    const [event, channels, , settings] = begun[0] ?? [];
    expect(event).toMatchObject({ ...said(), payload: { at } });
    expect(channels).toEqual(['main']);
    expect(settings).toMatchObject({ whenBusy: 'steer', idempotencyKey: 'once' });
    const [main] = network.getChannels().values();
    expect(own.publish).toHaveBeenCalledWith([main], event);
  });

  it('is not sent with a secret in it', () => {
    const event = { ...said(), name: 'tell', payload: { secret: Redacted.make('s3cret') } };
    const start = { event, channels: ['main'], data: dataOf(event), isAwaited: false };
    expect(startRequestOf(start, internalsOf(plane).payloads)).toBeUndefined();
  });

  it('is published on the channels that this version of the network has', async () => {
    const { begin, begun } = setUp();
    await begin(sent(said(), { channels: ['main', 'of-a-newer-version'] }));
    expect(begun[0]?.[1]).toEqual(['main']);
  });
});

describe('an event that another process has sent', () => {
  it('begins nothing when it waits here already', async () => {
    const { begin, begun, own, decided } = setUp();
    own.registry.find.mockReturnValue(running);
    await begin(sent());
    expect(begun).toEqual([]);
    // It is decided when that one has its turn.
    expect(decided).not.toHaveBeenCalled();
  });

  it.each([
    'whereTo',
    'startedWith',
  ] as const)('is done with when it was sent before, as `%s` knows', async (how) => {
    const { begin, begun, own, decided } = setUp();
    if (how === 'whereTo') own.registry.whereTo.mockReturnValue(running.meta);
    else own.registry.startedWith.mockReturnValue(running);
    await begin(sent(said(), { idempotencyKey: 'once' }));
    expect(begun).toEqual([]);
    expect(decided).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['is begun with when its own process had left it to the one that is gone', 'r', true, 1],
    ['is done with when another process has begun a run with it', 'another', true, 0],
    ['is done with when its run is over', 'r', false, 0],
  ])('%s', async (_, runId, isUnbegun, times) => {
    const { begin, begun, own, decided } = setUp();
    const earlier = { runId, contextId: 'chat', startId: 'r-start', isTaker: false };
    own.internals.mockReturnValue({
      ...internalsOf(plane),
      runInfo: () => ({ contextId: 'chat', earlier }) as never,
      forgetUnbegun: () => isUnbegun,
    });
    await begin(sent());
    expect(begun).toHaveLength(times);
    expect(decided).toHaveBeenCalledTimes(1 - times);
  });

  it('begins nothing when the agents have stopped while it was read', async () => {
    const { begin, begun, own, decided } = setUp();
    own.beginRun.mockReturnValue(undefined);
    await begin(sent());
    expect(begun).toEqual([]);
    // It is not lost: whoever goes on with the run gets it.
    expect(decided).not.toHaveBeenCalled();
  });

  it.each([
    ['what it says is none', { event: { ...said(), payload: { at: 'soon' } } }],
    ['it is of another version', { data: { version: 9 } as unknown as RunData }],
  ])('holds up no others when %s', async (_, wrong) => {
    const { starts, begun, own, decided, works } = setUp();
    starts.begin(sent(said('wrong'), wrong), 'taker', decided);
    starts.begin(sent(said('next')), 'taker', () => {});
    await Promise.all(works);
    expect(decided).toHaveBeenCalledTimes(1);
    expect(begun.map(([{ meta }]) => meta.runId)).toEqual(['next']);
    expect(own.logger.warn.mock.calls).toEqual([
      [
        expect.stringContaining('cannot read say, which another process has sent'),
        expect.anything(),
      ],
    ]);
  });

  it('begins no run in a conversation that was deleted meanwhile, unless nobody knows', async () => {
    const { begin, begun } = setUp();
    await begin(sent());
    const { copy } = begun[0]?.[3] ?? {};
    await expect(copy?.assertWanted()).rejects.toThrow(ConversationDeletedError);
    const get = vi.spyOn(runs, 'get').mockRejectedValue(new Error('down'));
    await copy?.assertWanted();
    expect(get).toHaveBeenCalledTimes(1);
    get.mockRestore();
  });

  it('is begun with when the run it was sent to has not dealt with it', async () => {
    const { starts, begun, works } = setUp();
    const run = { runId: 'taker', key: { namespace: 'anonymous', contextId: 'chat' } };
    const left = [{ version: 1, kind: 'cancel' }, sent(), 'something else'];
    starts.beginLeft(left.map((body, n) => ({ id: `m${n}`, body, run })) as never);
    await Promise.all(works);
    expect(begun.map(([{ meta }]) => meta.runId)).toEqual(['r']);
  });
});

describe('the report of a detached run that another process has sent', () => {
  const answer: StoredEvent = {
    name: 'dug',
    meta: { runId: 'child', contextId: 'mine', eventId: 'a1' },
    payload: { job: 'x' },
  };
  const ended = (): Envelope => ({
    ...said(),
    name: 'm4trix:child.ended',
    payload: {
      ...{ runId: 'child', contextId: 'mine', event: 'dig', status: 'completed', detached: true },
      result: { name: 'dug', meta: { eventId: 'a1' } },
    },
  });
  const report = {
    ...{ runId: 'r0', contextId: 'chat', agentId: 'listener', event: 'dig' },
    ...{ publishesTo: ['main'], tasks: ['tasks'] },
  } as unknown as NonNullable<StartRequest['report']>;
  const resultIn = (event: Envelope | undefined): unknown =>
    event && (triggerOf(event).payload as { result?: unknown }).result;

  it('has the answer with it, for the principal of the run', async () => {
    const { begin, begun, own } = setUp();
    own.store.readRun.mockResolvedValue([answer]);
    const event = ended();
    const data = dataOf(event, 'ada');
    const meta = { ...event.meta, principalId: 'ada' };
    await begin({ ...sent(event, { report, data }), event: { ...event, meta } });
    const [begins, channels, , settings] = begun[0] ?? [];
    expect(own.store.readRun).toHaveBeenCalledWith(
      { namespace: 'principal:ada', contextId: 'mine' },
      'child',
    );
    expect(resultIn(begins)).toMatchObject({ name: 'dug', payload: { job: 'x' } });
    expect(channels).toEqual(['main', 'tasks']);
    expect(settings?.begun?.publishesTo).toEqual([expect.any(ConfiguredChannel)]);
  });

  it('is told without the answer when the store does not say that', async () => {
    const { begin, begun, own } = setUp();
    own.store.readRun.mockRejectedValue(new Error('down'));
    await begin(sent(ended(), { report }));
    expect(resultIn(begun[0]?.[0])).toEqual({ name: 'dug', meta: { eventId: 'a1' } });
  });
});
