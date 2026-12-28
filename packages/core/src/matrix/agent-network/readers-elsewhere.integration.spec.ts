import { describe, expect, it, vi } from 'vitest';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { AcceptedRun } from '../io/types.js';
import { connectionTo } from './stores/connection.spec-helper.js';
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
 * A run that a request has begun ends when nobody reads it for `reconnectWindow`. Whoever reads it in
 * another process counts, too.
 */

useTalks();

const WINDOW = 5 * SECOND;
const sse = registerSSEStream({ triggerEvents: [Say], reconnectWindow: WINDOW });
type App = Awaited<ReturnType<typeof startTalk>>['app'];

const pass = (millis: number) => soon(new Promise<void>((resolve) => setTimeout(resolve, millis)));
const post = (init: RequestInit = {}) =>
  new Request('http://test/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'hi' }),
    ...init,
  });

/** The run of a request in one process that nobody reads yet, and a second process. */
async function twoProcesses() {
  const shared = shareStore();
  const send = vi.spyOn(shared.runs, 'send');
  const one = await startTalk(shared);
  const other = await startTalk(shared);
  const begun = one.app.expose(sse).startRun?.({ request: post(), contextId });
  const run = (await soon(begun as Promise<unknown>)) as AcceptedRun;
  const isGoingOn = async () => (await shared.runs.get(key, run.runId))?.open === true;
  return { shared, send, one, other, run, isGoingOn };
}

/** Reads the stream of a request in `app`, until it leaves. */
function read(app: App, request: { lastEventId?: string; request?: Request }) {
  const leaving = new AbortController();
  const done = app
    .expose(sse)
    .createStream({ contextId, ...request, signal: leaving.signal }, async (stream) => {
      for await (const _ of stream);
    });
  return { done, leave: () => leaving.abort() };
}

/** Follows the conversation in `app`, until it leaves. */
function follow(app: App) {
  const following = app.events({ contextId })[Symbol.asyncIterator]();
  const done = (async () => {
    while (!(await following.next()).done);
  })();
  return { done, leave: () => void following.return?.() };
}

describe('a run that is read in another process', () => {
  it.each([
    ['its stream', ({ app }: { app: App }, run: AcceptedRun) => read(app, run)],
    ['its conversation', ({ app }: { app: App }) => follow(app)],
  ])('goes on for as long as somebody reads %s there', async (_, readIn) => {
    const { other, run, isGoingOn } = await twoProcesses();
    const first = readIn(other, run);
    const second = readIn(other, run);
    await pass(MINUTE);
    first.leave();
    await soon(first.done);
    await pass(MINUTE);
    expect(await isGoingOn()).toBe(true);

    second.leave();
    await soon(second.done);
    await pass(WINDOW);
    // Its process does not know at once that nobody is left.
    expect(await isGoingOn()).toBe(true);
    await pass(17 * SECOND);
    expect(await isGoingOn()).toBe(false);
  });

  it('ends after the window when nobody does', async () => {
    const { send, isGoingOn } = await twoProcesses();
    await pass(WINDOW - SECOND);
    expect(await isGoingOn()).toBe(true);
    await pass(2 * SECOND);
    expect(await isGoingOn()).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('goes on for a client that sends its request again to that process', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const other = await startTalk(shared);
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': 'key' };
    const first = read(one.app, { request: post({ headers }) });
    await pass(SECOND);
    first.leave();
    const again = read(other.app, { request: post({ headers }) });
    await pass(MINUTE);
    expect(one.heard).toEqual(['hi']);
    expect(one.atWork.size).toBe(1);
    one.releaseAll();
    await soon(Promise.all([again.done, first.done]));
  });
});

describe('what it costs that a run is read in another process', () => {
  it('is one message in ten seconds, however many read it', async () => {
    const { send, one, other, run } = await twoProcesses();
    const readers = Array.from({ length: 50 }, (_, i) =>
      i % 2 === 0 ? read(other.app, run) : follow(other.app),
    );
    await pass(SECOND);
    send.mockClear();
    await pass(MINUTE);
    expect(send).toHaveBeenCalledTimes(6);
    one.releaseAll();
    await pass(2 * SECOND);
    send.mockClear();
    await pass(MINUTE);
    expect(send).not.toHaveBeenCalled();
    for (const { leave } of readers) leave();
    await soon(Promise.all(readers.map(({ done }) => done)));
  });

  it('is nothing for a run that needs no reader, or is over', async () => {
    const { send, one, other, run } = await twoProcesses();
    one.releaseAll();
    await pass(SECOND);
    const late = read(other.app, run);
    await soon(late.done);
    await one.app.start(say('no request'), { contextId, whenBusy: 'parallel' });
    const following = follow(other.app);
    await pass(MINUTE);
    expect(send).not.toHaveBeenCalled();
    following.leave();
    await soon(following.done);
  });

  it('is nothing for who leaves before it is known whether the run needs a reader', async () => {
    const { shared, send } = await twoProcesses();
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call === 'runs.get') await new Promise((resolve) => setTimeout(resolve, 300));
      return goOn();
    });
    const other = await startTalk({ store });
    const following = follow(other.app);
    await pass(200);
    following.leave();
    await pass(SECOND);
    expect(send).not.toHaveBeenCalled();
  });

  it('is asked again when the store has failed', async () => {
    const { shared, run, isGoingOn } = await twoProcesses();
    let failures = 1;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call === 'runs.send' && failures-- > 0) throw new Error('the store is away');
      return goOn();
    });
    const other = await startTalk({ store });
    const page = read(other.app, run);
    await pass(3 * SECOND);
    page.leave();
    await soon(page.done);
    // It has left before anybody knew of it.
    await pass(WINDOW);
    expect(await isGoingOn()).toBe(false);
    expect(failures).toBe(0);
  });
});
