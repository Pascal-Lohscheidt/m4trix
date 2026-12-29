import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { ExposeRunNotFoundError } from '../io/expose-errors.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { AcceptedRun, ExposedStream } from '../io/types.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope, RunMeta } from './envelope.js';
import { eventually } from './fake-clock.spec-helper.js';
import type { TrackedRun } from './plane-internals.js';
import { sharedStore } from './processes.spec-helper.js';
import { PositionNotFoundError } from './run-errors.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { breakableConnection, connectionTo } from './stores/connection.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import {
  contextId,
  key,
  MINUTE,
  SECOND,
  shareStore,
  soon,
  startTalk,
  timeOf,
  useTalks,
} from './talks.spec-helper.js';
import { Said, Say, say } from './when-busy.spec-helper.js';

/** Runs of another process, as somebody sees them who follows them in this one. */

useTalks();

const { completed, failed, childStarted, childEnded } = RunLifecycleEvent;

/** Counts the calls that a process makes to its store. */
function count(store: AgentNetworkStore) {
  const calls: Record<string, number> = {};
  const counted = <T extends object>(of: T): T =>
    new Proxy(of, {
      get: (target, name, self) => {
        const value = Reflect.get(target, name, self);
        if (name === 'runs') return counted(value as object);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls[String(name)] = (calls[String(name)] ?? 0) + 1;
          return Reflect.apply(value, target, args);
        };
      },
    });
  return {
    store: counted(store),
    /** Those since it was asked last. */
    calls: () => {
      const made = { ...calls };
      for (const name of Object.keys(calls)) delete calls[name];
      return made;
    },
  };
}

/** Reads on and on, and has what came so far. */
function read(events: AsyncIterable<Envelope>) {
  const seen: Envelope[] = [];
  const iterator = events[Symbol.asyncIterator]();
  const done = (async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      seen.push(next.value);
    }
  })();
  return {
    seen,
    done,
    texts: () => seen.map(textOf),
    stop: async () => {
      await iterator.return?.();
      await done;
    },
  };
}
const textOf = ({ name, payload }: Envelope): string => {
  const { text } = (payload ?? {}) as { text?: string };
  return text === undefined ? name : `${name}:${text}`;
};

const pass = (millis: number) => soon(new Promise<void>((resolve) => setTimeout(resolve, millis)));

const sse = registerSSEStream({ triggerEvents: [Say], reconnectWindow: '1 hour', children: true });
const steering = registerSSEStream({
  ...{ triggerEvents: [Say], reconnectWindow: '1 hour', whenBusy: 'steer' },
});

const queueing = registerSSEStream({ triggerEvents: [Say], reconnectWindow: '1 hour' });

type Talk = Awaited<ReturnType<typeof startTalk>>;

/** Goes on in `at` with the run that is at `lastEventId`, like a client that lost its line. */
function resume({ app }: Pick<Talk, 'app'>, lastEventId: string) {
  const seen: Envelope[] = [];
  const leaving = new AbortController();
  const done = app
    .expose(sse)
    .createStream({ lastEventId, signal: leaving.signal }, async (stream: ExposedStream) => {
      for await (const event of stream) seen.push(event);
    });
  return { seen, done, texts: () => seen.map(textOf), leave: () => leaving.abort() };
}

/** Begins a run in `at` for a client that wants no stream yet. */
const begin = async (
  { app }: Pick<Talk, 'app'>,
  text: string,
  {
    sse: how = sse,
    runId,
  }: { sse?: typeof sse | typeof steering; runId?: string | undefined } = {},
): Promise<AcceptedRun> => {
  const request = new Request('http://test/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': text },
    body: JSON.stringify({ text }),
  });
  const accepted = await soon(
    app.expose(how).startRun?.({ request, contextId, ...(runId && { runId }) }) as Promise<never>,
  );
  return accepted;
};

describe('a page that comes back to another process', () => {
  it('gets the rest of its run, and its end', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const other = await startTalk(shared);
    const run = await begin(one, 'hi');

    const page = resume(other, run.lastEventId);
    await pass(3 * SECOND);
    expect(page.texts()).toEqual([]);
    one.release('hi');
    expect(await timeOf(page.done)).toBeLessThanOrEqual(2 * SECOND);
    expect(page.texts()).toEqual(['said:hi', completed]);
  });

  it('is told how it ended when that was in between', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const other = await startTalk(shared);
    const run = await begin(one, 'hi');
    one.release('hi');
    await pass(SECOND);

    const page = resume(other, run.lastEventId);
    await soon(page.done);
    expect(page.texts()).toEqual(['said:hi', completed]);
  });

  it('is told that nobody knows the run only when the store does not, either', async () => {
    const shared = shareStore();
    const other = await startTalk(shared);
    const meta = { contextId, runId: 'old', eventId: 'e1' };
    await shared.inner.append(key, { name: 'say', payload: { text: 'hi' }, meta });
    const page = resume(other, `${contextId}/old/e1`);
    await soon(page.done);
    expect(page.seen).toEqual([
      expect.objectContaining({
        name: failed,
        payload: { error: expect.objectContaining({ kind: 'run-unavailable' }) },
      }),
    ]);
  });

  it('is told that the run failed when its process is gone', async () => {
    const shared = shareStore();
    const one = await startTalk({ store: shared.store });
    const other = await startTalk(shared);
    const run = await begin(one, 'hi');
    const page = resume(other, run.lastEventId);
    await pass(3 * SECOND);

    // Paused: it says and does nothing any more.
    shared.letLeasesEnd();
    await pass(15 * SECOND);
    await soon(page.done);
    expect(page.texts().slice(-1)).toEqual([failed]);
  });
});

describe('a page that waited for its turn, and comes back to another process', () => {
  it.each([
    ['ids that were made for it', undefined],
    ['an id of its own', 'mine'],
  ])('goes on with the run that took its message (%s)', async (_, runId) => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const other = await startTalk(shared);
    const run = await begin(one, 'first');
    const waiting = await begin(one, 'second', { sse: steering, runId });
    expect(waiting.lastEventId).toContain(`/${waiting.runId}/~`);
    one.release('first');
    await eventually(() => expect(one.heard).toEqual(['first', 'second']));

    const page = resume(other, waiting.lastEventId);
    await pass(3 * SECOND);
    expect(page.texts()).toEqual(['say:second']);
    expect(page.seen[0]?.meta.runId).toBe(run.runId);
    one.release('second');
    await soon(page.done);
    expect(page.texts()).toEqual(['say:second', 'said:second', completed]);

    // On the stream of the conversation, too.
    const following = read(other.app.events({ contextId }, { after: waiting.lastEventId }));
    await pass(SECOND);
    expect(following.texts()).toEqual(['say:second', 'said:second', completed]);
    await soon(following.stop());
  });

  it('has a place in the run as soon as the other process has begun that', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const other = await startTalk(shared);
    await begin(one, 'first');
    const ask = { sse: queueing, runId: 'mine' };
    const waiting = await begin(one, 'second', ask);
    expect((await begin(other, 'second', ask)).lastEventId).toContain('/mine/~');
    one.release('first');
    await eventually(() => expect(one.heard).toEqual(['first', 'second']));
    await pass(5 * SECOND);
    // The client asks again, as it has not heard the answer to its request.
    const { lastEventId } = await begin(other, 'second', ask);
    expect(lastEventId).toBe(waiting.lastEventId.replace('~', ''));
    one.release('second');
    const page = resume(other, lastEventId);
    await soon(page.done);
    expect(page.texts()).toEqual(['said:second', completed]);
    expect(other.heard).toEqual([]);
  });

  it('is refused while that waits, as only its own process knows of it', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const other = await startTalk(shared);
    await begin(one, 'first');
    const waiting = await begin(one, 'second', { sse: steering });
    await expect(soon(resume(other, waiting.lastEventId).done)).rejects.toThrow(
      ExposeRunNotFoundError,
    );
    const following = other.app.events({ contextId }, { after: waiting.lastEventId });
    await expect(soon(following[Symbol.asyncIterator]().next())).rejects.toThrow(
      PositionNotFoundError,
    );
    one.releaseAll();
  });
});

/** It does not ask the store for runs that nobody works on. */
const alone = { recovery: false } as const;

describe('a store that does not answer while somebody follows a run of another process', () => {
  it('is asked until it does, and nothing is lost or comes twice', async () => {
    let isAway = false;
    const shared = shareStore();
    const one = await startTalk(shared);
    const store = connectionTo(shared.store, async (_, goOn) => {
      if (isAway) throw new Error('the store is away');
      return goOn();
    });
    const other = await startTalk({ store }, { start: alone });
    const run = await begin(one, 'hi');
    const page = resume(other, run.lastEventId);
    const following = read(other.app.events({ contextId }, { after: { contextId } }));
    await pass(3 * SECOND);
    isAway = true;
    await pass(5 * SECOND);
    one.release('hi');
    await pass(5 * SECOND);
    expect(page.texts()).toEqual([]);
    const ofReads = other.error.mock.calls.filter(([message]) => message.includes('trying again'));
    expect(ofReads.map(([message]) => message)).toEqual([
      expect.stringContaining('what is new in the conversations that are followed, trying again'),
      expect.stringContaining(`about run ${run.runId}, trying again`),
    ]);
    isAway = false;
    await soon(page.done);
    expect(page.texts()).toEqual(['said:hi', completed]);
    await pass(2 * SECOND);
    expect(following.texts()).toEqual(['say:hi', 'said:hi', completed]);
    await soon(following.stop());
  });
});

describe('a run that is lost to another process', () => {
  it('goes on for who follows its conversation, with what that process adds', async () => {
    const shared = sharedStore();
    const one = await startTalk(shared);
    const run = await one.app.start(say('hi'), { contextId });
    const following = read(one.app.events({ contextId }, { after: { contextId } }));
    await pass(SECOND);
    expect(following.texts()).toEqual(['say:hi']);
    const [theirs] = await shared.takeOver();
    // It finds out when it wants to store that.
    one.release('hi');
    await pass(3 * SECOND);
    expect(one.network.getRunRegistry().has(run.runId)).toBe(false);
    await shared.goOn(theirs as RunRecord, 'said', { text: 'from there' });
    await pass(2 * SECOND);
    expect(following.texts()).toEqual(['say:hi', 'said:from there']);
    await shared.end(theirs as RunRecord, 'completed', { reason: 'settled' });
    await pass(2 * SECOND);
    expect(following.texts()).toEqual(['say:hi', 'said:from there', completed]);
    await soon(following.stop());
  });
});

describe('a run whose process is gone', () => {
  it.each([
    ['began while somebody followed its conversation', false],
    ['went on before that', true],
  ])('ends for who follows its conversation, when it %s', async (_, isBefore) => {
    const shared = shareStore();
    const its = breakableConnection(shared.store);
    const one = await startTalk(its);
    const other = await startTalk(shared, { start: alone });
    const start = () => one.app.start(say('hi'), { contextId });
    const early = isBefore && (await start());
    const following = read(other.app.events({ contextId }));
    await pass(2 * SECOND);
    if (!early) await start();
    await pass(3 * SECOND);

    its.cut();
    // Its lease, and until somebody asks.
    await pass(45 * SECOND);
    expect(following.seen.at(-1)).toMatchObject({
      name: failed,
      payload: { error: { kind: 'abandoned' } },
    });
    its.mend();
    await soon(following.stop());
  });

  it('is not looked for by who does not read on', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const { store, calls } = count(shared.store);
    const other = await startTalk({ store }, { start: alone });
    await one.app.start(say('hi'), { contextId });
    const events = other.app.events({ contextId }, { after: { contextId } });
    const reader = events[Symbol.asyncIterator]();
    expect((await soon(reader.next())).value).toMatchObject({ name: 'say' });
    await pass(5 * SECOND);
    calls();
    await pass(MINUTE);
    expect(calls()).toEqual({});
    await reader.return?.();
  });
});

describe('what following a run of another process costs', () => {
  it('is one question a second and another now and then, for one page or fifty', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const { store, calls } = count(shared.store);
    const other = await startTalk({ store }, { start: alone });
    const run = await begin(one, 'hi');

    const pages = [resume(other, run.lastEventId)];
    await pass(MINUTE);
    const ofOne = calls();
    expect(ofOne.readEnds).toBeGreaterThanOrEqual(55);
    expect(ofOne.readEnds).toBeLessThanOrEqual(61);
    expect(ofOne.readContext).toBeLessThanOrEqual(2);
    expect(ofOne.get).toBeLessThanOrEqual(8);
    expect(ofOne.readRun).toBe(2);

    for (let i = 1; i < 50; i++) pages.push(resume(other, run.lastEventId));
    await pass(2 * SECOND);
    calls();
    await pass(MINUTE);
    const ofAll = calls();
    expect(ofAll.readEnds).toBeLessThanOrEqual(61);
    expect(ofAll.readContext).toBeUndefined();
    expect(ofAll.get).toBeLessThanOrEqual(6);
    expect(ofAll.readRun).toBeUndefined();

    one.release('hi');
    await soon(Promise.all(pages.map(({ done }) => done)));
    expect(new Set(pages.map((page) => page.texts().join()))).toEqual(
      new Set([`said:hi,${completed}`]),
    );
    // Nobody is left who follows it.
    calls();
    await pass(MINUTE);
    expect(calls()).toEqual({});
  });

  it('is the same for who follows its conversation, for one or fifty', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const { store, calls } = count(shared.store);
    const other = await startTalk({ store }, { start: alone });
    await one.app.start(say('hi'), { contextId });
    const all = Array.from({ length: 50 }, () => read(other.app.events({ contextId })));
    await pass(3 * SECOND);
    calls();
    await pass(MINUTE);
    const { readEnds, get, ...rest } = calls();
    expect(readEnds).toBeLessThanOrEqual(62);
    expect(get).toBeLessThanOrEqual(6);
    expect(rest).toEqual({});
    await soon(Promise.all(all.map((following) => following.stop())));
    calls();
    await pass(MINUTE);
    expect(calls()).toEqual({});
  });

  it('is one question a second for all conversations that are followed, and no read of them', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const { store, calls } = count(shared.store);
    const { app } = await startTalk({ store }, { start: alone });
    const pages = Array.from({ length: 50 }, (_, index) =>
      read(app.events({ contextId: `chat-${index}` })),
    );
    await pass(2 * SECOND);
    calls();
    await pass(MINUTE);
    const idle = calls();
    expect(idle.readEnds).toBeGreaterThanOrEqual(59);
    expect(idle.readEnds).toBeLessThanOrEqual(61);
    expect(idle).toEqual({ readEnds: idle.readEnds });

    one.releaseAll();
    await soon((await one.app.start(say('hi'), { contextId: 'chat-7' })).outcome());
    await pass(2 * SECOND);
    expect(pages[7]?.texts()).toEqual(['say:hi', 'said:hi', completed]);
    // What is new is read, and nothing of the other chats.
    expect(calls().readContext).toBeLessThanOrEqual(6);
    await soon(Promise.all(pages.map((page) => page.stop())));
  });

  it('is one read for each piece of news', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    one.releaseAll();
    const { store, calls } = count(shared.store);
    const other = await startTalk({ store }, { start: alone });
    const following = read(other.app.events({ contextId }));
    await pass(2 * SECOND);
    calls();
    for (let i = 0; i < 10; i++) {
      await one.app.start(say(`${i}`), { contextId });
      await pass(2 * SECOND);
    }
    expect(following.texts()).toHaveLength(30);
    // A run may be heard of in two pieces.
    expect(calls().readContext).toBeLessThanOrEqual(12);
    await soon(following.stop());
  });

  it('is nothing for a run of its own', async () => {
    const shared = shareStore();
    const { store, calls } = count(shared.store);
    const one = await startTalk({ store }, { start: alone });
    one.releaseAll();
    await soon((await one.app.start(say('hi'), { contextId })).outcome());
    expect(calls()).toEqual({ open: 1, append: 1, close: 1 });
  });
});

describe('app.events in another process', () => {
  it('has the events of every run in the conversation, wherever that is', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const other = await startTalk(shared);
    for (const { releaseAll } of [one, other]) releaseAll();
    const following = read(other.app.events({ contextId }));
    await pass(0);

    await soon((await one.app.start(say('there'), { contextId })).outcome());
    await soon((await other.app.start(say('here'), { contextId })).outcome());
    await soon((await one.app.start(say('there again'), { contextId })).outcome());
    await pass(2 * SECOND);
    expect(following.texts()).toEqual(
      ['there', 'here', 'there again'].flatMap((text) => [
        `say:${text}`,
        `said:${text}`,
        completed,
      ]),
    );
    await soon(following.stop());
  });
});

const Dig = AgentNetworkEvent.of('dig', S.Struct({ text: S.String }));

/** Has the speaker of its own network say what it is told, by default in a conversation of its own. */
const delegateTo = (options: { contextId?: string } = {}) =>
  Agent.of('delegate')
    .listensTo([Dig])
    .emits([Say, Said])
    .logic(async ({ triggerEvent, emit, run }) => {
      const { text } = triggerEvent.payload;
      const said = await run(say(text), { until: Said, ...options });
      emit(Said.make({ text: `${said.text}, it says` }));
    });
const delegate = delegateTo();

describe('the runs begun in a run of another process', () => {
  const asSeen = [
    childStarted,
    'say:deep',
    'said:deep',
    completed,
    childEnded,
    'said:deep, it says',
    completed,
  ];

  it('come with it, each before its end', async () => {
    const shared = shareStore();
    const one = await startTalk(shared, { agents: [delegate] });
    const other = await startTalk(shared, { agents: [delegate] });
    const run = await one.app.start(Dig.make({ text: 'deep' }), { contextId });
    await pass(SECOND);
    const [first] = (await shared.inner.readContext(key)).events;
    const page = resume(other, `${contextId}/${run.runId}/${first?.meta.eventId}`);
    const following = read(
      other.app.events({ contextId }, { after: { contextId }, children: true }),
    );
    await pass(3 * SECOND);
    expect(page.texts()).toEqual(asSeen.slice(0, 2));
    expect(following.texts()).toEqual(['dig:deep', ...asSeen.slice(0, 2)]);

    one.release('deep');
    await soon(page.done);
    expect(page.texts()).toEqual(asSeen);
    await pass(2 * SECOND);
    expect(following.texts()).toEqual(['dig:deep', ...asSeen]);
    await soon(following.stop());
  });

  it.each([
    // There what it began with is stored before the run says that it has begun one.
    ['in the same conversation', { contextId }, 2],
    ['in one of its own', {}, 1],
  ])('come once to who follows from their beginning on, %s', async (_, options, first) => {
    const shared = shareStore();
    const agents = [delegateTo(options)];
    const one = await startTalk(shared, { agents });
    const other = await startTalk(shared, { agents });
    await one.app.start(Dig.make({ text: 'deep' }), { contextId });
    await pass(SECOND);
    const { events } = await shared.inner.readContext(key);
    const begun = events.find(({ name }) => name === childStarted) as StoredEvent;
    const following = read(
      other.app.events({ contextId }, { after: begun.meta as never, children: true }),
    );
    await pass(3 * SECOND);
    expect(following.texts()).toEqual(['say:deep'].slice(first - 1));
    one.release('deep');
    await pass(3 * SECOND);
    expect(following.texts()).toEqual(asSeen.slice(first));
    await soon(following.stop());
  });

  it('go on without a gap when they come to this process', async () => {
    const shared = shareStore();
    const one = await startTalk(shared, { agents: [delegate] });
    const other = await startTalk(shared, { agents: [delegate] });
    await one.app.start(Dig.make({ text: 'deep' }), { contextId });
    const following = read(
      other.app.events({ contextId }, { after: { contextId }, children: true }),
    );
    await pass(SECOND);
    expect(following.texts()).toEqual(['dig:deep', childStarted, 'say:deep']);

    const { runId, contextId: ofChild } = following.seen[2]?.meta as RunMeta;
    const append = (text: string) => {
      const meta = { runId, contextId: ofChild, eventId: text };
      const event = { name: 'said', payload: { text }, meta };
      return shared.inner.append({ ...key, contextId: ofChild }, event).then(() => event);
    };
    // Its process has stored something that nobody here has read yet. Then the run is here.
    await append('there');
    const { registry, tell, leave } = comeTo(other, { runId, contextId: ofChild });
    expect(registry.find(runId, undefined)).toBeDefined();
    tell(await append('here'));
    await pass(0);
    expect(following.texts().slice(3)).toEqual(['said:there', 'said:here']);
    leave();
    await soon(following.stop());
    one.releaseAll();
  });
});

/** Has the run `meta` go on in the process of `talk`, as when that has taken it over. */
function comeTo({ app, network }: Talk, meta: RunMeta) {
  const registry = network.getRunRegistry();
  const { plane } = app;
  const listeners = new Set<(event: Envelope) => void>();
  const run = {
    listen: (listener: (event: Envelope) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    writing: () => undefined,
    outcome: () => undefined,
    elsewhere: () => undefined,
    neverBegan: () => false,
  } as unknown as TrackedRun;
  const leave = registry.add({ plane, meta, principalId: undefined, run, isChild: true });
  return {
    registry,
    leave,
    tell: (event: Envelope) => {
      for (const listener of listeners) listener(event);
    },
  };
}
