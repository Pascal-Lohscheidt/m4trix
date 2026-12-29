import { describe, expect, it, vi } from 'vitest';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { AcceptedRun } from '../io/types.js';
import type { Envelope } from './envelope.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import { breakableConnection } from './stores/connection.spec-helper.js';
import {
  contextId,
  key,
  MINUTE,
  SECOND,
  shareStore,
  soon,
  startTalk,
  useTalks,
} from './talks.spec-helper.js';
import { Say, say } from './when-busy.spec-helper.js';

/**
 * Three processes: the first one has a run and is gone, the third one finds that out and carries it on.
 * Whoever follows the run, or has something for it, is in the second one, and cannot tell.
 */

useTalks();

const { recovered, completed, cancelled } = RunLifecycleEvent;

const pass = (millis: number) => soon(new Promise<void>((resolve) => setTimeout(resolve, millis)));

async function threeProcesses() {
  const shared = shareStore();
  const its = breakableConnection(shared.store);
  const first = await startTalk(its);
  const second = await startTalk(shared, { start: { recovery: false } });
  const third = await startTalk(shared);
  return {
    shared,
    first,
    second,
    third,
    kill: its.cut,
    /** Resolves when the third one is at work on `text`. */
    untilCarriedOn: (text: string) =>
      soon(vi.waitFor(() => expect(third.heard).toContain(text), { timeout: 2 * MINUTE })),
  };
}

const textOf = ({ name, payload }: Pick<Envelope, 'name' | 'payload'>): string => {
  const { text } = (payload ?? {}) as { text?: string };
  return text === undefined ? name : `${name}:${text}`;
};

/** Reads on and on, and has what came so far. */
function read(events: AsyncIterable<Envelope>) {
  const seen: Envelope[] = [];
  const iterator = events[Symbol.asyncIterator]();
  const done = (async () => {
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      seen.push(next.value);
    }
  })();
  return { texts: () => seen.map(textOf), stop: () => iterator.return?.(), done };
}

type App = Awaited<ReturnType<typeof startTalk>>['app'];

const WINDOW = 5 * SECOND;
const sse = registerSSEStream({ triggerEvents: [Say], reconnectWindow: WINDOW });

/** Begins a run for a client that has no stream yet. */
const post = async (app: App, text: string): Promise<AcceptedRun> => {
  const request = new Request('http://test/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  return soon(app.expose(sse).startRun?.({ request, contextId }) as Promise<AcceptedRun>);
};

/** The page of that client, which lost its line and came to `app`. */
function openPage(app: App, { lastEventId }: AcceptedRun) {
  const seen: Envelope[] = [];
  const leaving = new AbortController();
  const done = app
    .expose(sse)
    .createStream({ contextId, lastEventId, signal: leaving.signal }, async (stream) => {
      for await (const event of stream) seen.push(event);
    });
  return { texts: () => seen.map(textOf), leave: () => leaving.abort(), done };
}

describe('a run that is carried on in a third process', () => {
  it('goes on for all who follow it: each event once, and its end', async () => {
    const { shared, first, second, third, kill, untilCarriedOn } = await threeProcesses();
    const run = await post(first.app, 'hi');
    const page = openPage(second.app, run);
    const following = read(second.app.events({ contextId }, { after: { contextId } }));
    await pass(3 * SECOND);
    expect(following.texts()).toEqual(['say:hi']);
    kill();
    await untilCarriedOn('hi');
    third.release('hi');
    await soon(page.done);

    expect(page.texts()).toEqual([recovered, 'said:hi', completed]);
    await pass(2 * SECOND);
    expect(following.texts()).toEqual(['say:hi', ...page.texts()]);
    expect(await shared.stored()).toEqual(['say', recovered, 'said', completed]);
    await following.stop();
  });

  it('goes on without a reader, too: only the process of the request waits for one', async () => {
    const { shared, first, second, third, kill, untilCarriedOn } = await threeProcesses();
    const run = await post(first.app, 'hi');
    const page = openPage(second.app, run);
    await pass(3 * SECOND);
    kill();
    await untilCarriedOn('hi');
    page.leave();
    await soon(page.done);
    await pass(MINUTE);
    third.release('hi');
    await pass(SECOND);
    expect(await shared.stored()).toEqual(['say', recovered, 'said', completed]);
  });

  it('has its outcome for who asked for it with its key', async () => {
    const { first, second, third, kill, untilCarriedOn } = await threeProcesses();
    const options = { contextId, idempotencyKey: 'once' };
    const { runId } = await first.app.start(say('hi'), options);
    const handle = await soon(second.app.start(say('hi'), options));
    expect(handle).toMatchObject({ runId, duplicate: true });
    const events = read(handle.events());
    kill();
    await untilCarriedOn('hi');
    third.release('hi');
    expect(await soon(handle.outcome())).toMatchObject({ status: 'completed' });
    await soon(events.done);
    expect(events.texts()).toEqual(['say:hi', recovered, 'said:hi', completed]);
  });

  it('is told from the message on that steered it, also when it was here in between', async () => {
    const shared = shareStore();
    const [ofFirst, ofSecond] = [1, 2].map(() => breakableConnection(shared.store));
    const first = await startTalk(ofFirst);
    const second = await startTalk(ofSecond);
    const untilAtWork = ({ heard }: typeof first) =>
      soon(vi.waitFor(() => expect(heard).toContain('wait'), { timeout: 2 * MINUTE }));

    await first.app.start(say('hi'), { contextId });
    const steering = second.app.start(say('wait'), { contextId, whenBusy: 'steer' });
    // The first one gets it with its next sign of life.
    await pass(5 * SECOND);
    first.release('hi');
    const handle = await soon(steering);
    const events = read(handle.events());
    await untilAtWork(first);
    ofFirst.cut();
    await untilAtWork(second);
    ofSecond.cut();
    const third = await startTalk(shared);
    await untilAtWork(third);
    ofSecond.mend();
    await pass(5 * SECOND);
    third.release('wait');

    expect(await soon(handle.outcome())).toMatchObject({ status: 'completed' });
    await soon(events.done);
    const told = ['say:wait', recovered, recovered, 'said:wait', completed];
    expect(events.texts()).toEqual(told);
    expect((await shared.inner.readContext(key)).events.map(textOf)).toEqual([
      ...['say:hi', 'said:hi'],
      ...told,
    ]);
  });
});

describe('a message for a conversation whose run is carried on in a third process', () => {
  /** Whether it is sent while the first process is there, or when nobody knows yet that it is gone. */
  const moments = [
    ['before that', false],
    ['meanwhile', true],
  ] as const;

  it.each(moments)('steers it, sent %s', async (_, isGone) => {
    const { shared, first, second, third, kill, untilCarriedOn } = await threeProcesses();
    const { runId } = await first.app.start(say('hi'), { contextId });
    if (isGone) kill();
    const steering = soon(second.app.start(say('wait'), { contextId, whenBusy: 'steer' }));
    await pass(3 * SECOND);
    if (!isGone) kill();
    await untilCarriedOn('hi');
    // It gets the message with one of its next signs of life.
    await pass(5 * SECOND);
    third.releaseAll();
    expect(await soon((await steering).outcome())).toMatchObject({ status: 'completed' });

    const { events } = await shared.inner.readContext(key);
    const texts = events.map(textOf);
    expect([...texts].sort()).toEqual(
      ['say:hi', 'say:wait', recovered, 'said:hi', 'said:wait', completed].sort(),
    );
    expect(texts.at(-1)).toBe(completed);
    expect(new Set(events.map(({ meta }) => meta.runId))).toEqual(new Set([runId]));
    expect(second.heard).toEqual([]);
  });

  it.each(moments)('interrupts it, sent %s', async (_, isGone) => {
    const { shared, first, second, third, kill } = await threeProcesses();
    const { runId } = await first.app.start(say('hi'), { contextId });
    kill();
    if (!isGone) {
      await soon(vi.waitFor(() => expect(third.heard).toEqual(['hi']), { timeout: 2 * MINUTE }));
    }
    second.releaseAll();
    const next = await soon(second.app.start(say('stop'), { contextId, whenBusy: 'interrupt' }));
    expect(await soon(next.outcome())).toMatchObject({ status: 'completed' });

    const { events } = await shared.inner.readContext(key);
    expect(events.map(textOf)).toEqual([
      'say:hi',
      ...(isGone ? [] : [recovered]),
      ...[cancelled, 'say:stop', 'said:stop', completed],
    ]);
    expect(events.find(({ name }) => name === cancelled)?.meta.runId).toBe(runId);
    expect(third.heard).toEqual(isGone ? [] : ['hi']);
  });

  it.each(moments)('waits until it is over, sent %s', async (_, isGone) => {
    const { shared, first, second, third, kill, untilCarriedOn } = await threeProcesses();
    await first.app.start(say('hi'), { contextId });
    if (isGone) kill();
    second.releaseAll();
    const waiting = second.app.start(say('next'), { contextId, whenBusy: 'queue' });
    await pass(3 * SECOND);
    if (!isGone) kill();
    await untilCarriedOn('hi');
    await pass(MINUTE);
    expect(second.heard).toEqual([]);
    third.release('hi');
    expect(await soon((await soon(waiting)).outcome())).toMatchObject({ status: 'completed' });
    expect((await shared.inner.readContext(key)).events.map(textOf)).toEqual([
      ...['say:hi', recovered, 'said:hi', completed],
      ...['say:next', 'said:next', completed],
    ]);
  });

  it('is that run when it was sent to both, and waits where that is carried on', async () => {
    const shared = shareStore();
    const its = breakableConnection(shared.store);
    const first = await startTalk(its);
    const second = await startTalk(shared);
    const options = { contextId, runId: 'again', idempotencyKey: 'again' };
    await first.app.start(say('hi'), { contextId });
    first.app.start(say('again'), options).catch(() => {});
    const next = second.app.start(say('next'), { contextId });
    const again = second.app.start(say('again'), options);
    await pass(SECOND);
    first.release('hi');
    await soon(vi.waitFor(() => expect(first.heard).toEqual(['hi', 'again'])));
    its.cut();
    // What is first in line there waits for that run, and can only see that it is in the way.
    const isAtWork = () => expect(second.heard).toEqual(['again']);
    await soon(vi.waitFor(isAtWork, { timeout: 2 * MINUTE }));
    second.releaseAll();
    const handle = await soon(again);
    expect(handle).toMatchObject({ runId: 'again', duplicate: true });
    expect(await soon(handle.outcome())).toMatchObject({ status: 'completed' });
    expect(await soon((await soon(next)).outcome())).toMatchObject({ status: 'completed' });
    expect((await shared.inner.readContext(key)).events.map(textOf)).toEqual([
      ...['say:hi', 'said:hi', completed],
      ...['say:again', recovered, 'said:again', completed],
      ...['say:next', 'said:next', completed],
    ]);
  });
});
