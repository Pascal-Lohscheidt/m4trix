import { afterEach, describe, expect, test, vi } from 'vitest';
import { RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import { MAX_WAITING } from '../agent-network/run-places.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { createTalk, names, Said, Say, say } from '../agent-network/when-busy.spec-helper.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import { openPage, type Page } from './page.spec-helper.js';
import { registerSSEStream, type SseProxyConsumerOptions } from './proxy-consumer.js';
import type { AcceptedRun } from './types.js';

/**
 * Runs that wait for their conversation, for clients that follow the conversation instead of the
 * run, and for those that take no stream when they begin one (202).
 */

const { queued, cancelled, completed } = RunLifecycleEvent;
const whole = ['say', 'said', completed];
const contextId = 'c';

const cleanUps: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

/** The first run `r1` goes on, asked by a client that reads its stream. */
async function open(options: SseProxyConsumerOptions = {}) {
  const talk = createTalk();
  const app: RunningNetwork = await talk.network.start();
  const api = app.expose(
    registerSSEStream({
      triggerEvents: [Say],
      auth: ({ request }) => {
        const user = request?.headers.get('x-user');
        return { allowed: true, ...(user && { principal: { id: user } }) };
      },
      ...options,
    }),
  );
  const paramOf = (request: Request, name: string): string =>
    new URL(request.url).searchParams.get(name) ?? '';
  /** What a host was told to wait for, and how much of that is done. */
  const works: Promise<unknown>[] = [];
  let worksDone = 0;
  const endpoint = FetchEndpoint.from(api, {
    requestToContextId: (request) => paramOf(request, 'chat'),
    requestToRunId: (request) => paramOf(request, 'run'),
    waitUntil: (work) => {
      works.push(work.then(() => worksDone++));
    },
  });
  const pages: Page[] = [];
  const read = (handler: Parameters<typeof openPage>[0], request: Request): Page => {
    const page = openPage(handler, request);
    pages.push(page);
    return page;
  };
  cleanUps.push(async () => {
    talk.releaseAll();
    for (const page of pages) page.leave();
    await app.stop();
  });
  const post = (text: string, accept: string): Request =>
    new Request(`http://test/api?chat=${contextId}&run=r${text}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept },
      body: JSON.stringify({ text }),
    });
  const headersOf = (position: string | undefined, user: string | undefined) => ({
    ...(position !== undefined && { 'last-event-id': position }),
    ...(user && { 'x-user': user }),
  });
  /** Begins a run, and reads its stream. */
  const send = (text: string): Page => read(endpoint.handler(), post(text, 'text/event-stream'));
  /** Begins a run without a stream. */
  const accept = async (text: string) => {
    const response = await endpoint.handler()(post(text, 'application/json'));
    return { status: response.status, body: (await response.json()) as AcceptedRun };
  };
  const follow = (position?: string, { chat = contextId, user }: Record<string, string> = {}) =>
    read(
      endpoint.conversationHandler(),
      new Request(`http://test/events?chat=${chat}`, { headers: headersOf(position, user) }),
    );
  const comeBack = (position: string): Page =>
    read(
      endpoint.handler(),
      new Request('http://test/api', { method: 'POST', headers: headersOf(position, undefined) }),
    );
  const first = send('1');
  await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
  const isGoingOn = (runId: string): boolean => talk.network.getRunRegistry().has(runId);
  const doneWorks = (): number => worksDone;
  return { ...talk, app, send, accept, follow, comeBack, first, isGoingOn, works, doneWorks };
}

const until = (page: Page, seen: readonly string[]) =>
  vi.waitFor(() => expect(page.names()).toEqual(seen));

describe('a run that waits, begun by a request that accepts only JSON', () => {
  test('is answered at once, with a position that both streams know', async () => {
    const talk = await open();
    const { status, body } = await talk.accept('2');
    expect(status).toBe(202);
    expect(body).toEqual({
      runId: 'r2',
      contextId,
      lastEventId: expect.stringMatching(/^c\/r2\/~/),
    });
    expect(talk.runsStored()).toEqual(['r1']);

    const run = talk.comeBack(body.lastEventId);
    const conversation = talk.follow(body.lastEventId);
    const app = talk.app.events({ contextId }, { after: body.lastEventId })[Symbol.asyncIterator]();
    const told = app.next();
    await Promise.all([run, conversation].map((page) => until(page, [queued])));
    expect((await told).value).toMatchObject({ name: queued, meta: { runId: 'r2' } });
    talk.releaseAll();
    await run.done;
    expect(run.names()).toEqual([queued, ...whole]);
    // What is left of the run before it comes first.
    await until(conversation, [queued, 'said', completed, ...whole]);
    for (const name of ['said', completed, ...whole]) {
      expect((await app.next()).value).toMatchObject({ name });
    }
    await app.return?.();
  });

  test('is refused as a request for a stream is: with `reject`, and when the line is full', async () => {
    const refusing = await open({ whenBusy: 'reject' });
    const busy = { status: 409, body: { error: 'conversation_busy', runId: 'r1' } };
    expect(await refusing.accept('2')).toEqual(busy);
    expect(refusing.isGoingOn('r2')).toBe(false);

    const { accept, app, network } = await open();
    for (let i = 0; i < MAX_WAITING; i++) await app.start(say(`w${i}`), { contextId });
    expect(await accept('2')).toEqual(busy);
    expect(await network.getRunPlaces().inspect()).toEqual({ open: 1, inLine: MAX_WAITING });
  });

  test('is what the host waits for, until it has had its turn and is over', async () => {
    const { accept, release, works, doneWorks, first, runsStored } = await open();
    await accept('2');
    release('1');
    await first.done;
    await vi.waitFor(() => expect(doneWorks()).toBe(1));
    expect(works).toHaveLength(2);
    release('2');
    await Promise.all(works);
    expect(runsStored()).toEqual(['r1', 'r2']);
  });

  test('has a reader as long as somebody follows its conversation', async () => {
    const { accept, follow, isGoingOn, first, heard, runsStored } = await open({
      reconnectWindow: 30,
    });
    const [one, two] = [follow(), follow()];
    await vi.waitFor(() => expect([one.status(), two.status()]).toEqual([200, 200]));
    await accept('2');
    // Read by a client of its own, and by two that follow; then by one of them.
    first.leave();
    one.leave();
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect([isGoingOn('r1'), isGoingOn('r2')]).toEqual([true, true]);
    two.leave();
    await vi.waitFor(() => expect([isGoingOn('r1'), isGoingOn('r2')]).toEqual([false, false]));
    // It is in the conversation, but nobody has worked on it.
    expect([heard, runsStored()]).toEqual([['1'], ['r1', 'r2']]);
  });

  test('needs one only once it has begun: then it has the reconnectWindow', async () => {
    const { accept, first, heard, isGoingOn, release } = await open({ reconnectWindow: 30 });
    await accept('2');
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect([isGoingOn('r1'), isGoingOn('r2')]).toEqual([true, true]);
    release('1');
    await first.done;
    await vi.waitFor(() => expect(heard).toEqual(['1', '2']));
    await vi.waitFor(() => expect(isGoingOn('r2')).toBe(false));
  });
});

describe('who follows a conversation', () => {
  test('sees where its runs stand in line, also with `events`, and how those end that never begin', async () => {
    const talk = await open({ events: [Said.name] });
    const early = talk.follow();
    await vi.waitFor(() => expect(early.status()).toBe(200));
    talk.send('2');
    await vi.waitFor(() => expect(early.positions()).toEqual([1]));
    talk.send('3');
    await vi.waitFor(() => expect(early.positions()).toEqual([1, 2]));
    // Whoever comes now is told of both.
    const late = talk.follow();
    await vi.waitFor(() => expect(late.positions()).toEqual([1, 2]));
    // Nothing of them is stored, so the position is still that of the last event that is.
    const position = `c/r1/${talk.stored[0]?.meta.eventId}`;
    expect(late.frames.map(({ id }) => id)).toEqual([position, position, position]);

    await talk.app.cancel('r2');
    const ofRun = (page: Page, runId: string) =>
      names(page.events().filter(({ meta }) => meta.runId === runId));
    for (const page of [early, late]) {
      await vi.waitFor(() => expect(ofRun(page, 'r2')).toEqual([queued, cancelled]));
      await vi.waitFor(() => expect(page.positions()).toEqual([1, 2, 1]));
    }
    talk.releaseAll();
    await vi.waitFor(() => {
      expect(ofRun(late, 'r1')).toEqual(['said', completed]);
      expect(ofRun(late, 'r3')).toEqual([queued, queued, 'said', completed]);
    });
    expect(names(talk.stored)).toEqual([...whole, ...whole]);
  });

  test('goes on where its run waited, however much has happened since: everything once, in order', async () => {
    const talk = await open();
    const second = talk.send('2');
    await until(second, [queued]);
    const position = second.lastEventId();
    second.leave();
    // In the moment it begins, too.
    talk.releaseAll();
    const pages: Page[] = [];
    for (let i = 0; i < 20; i++) {
      pages.push(talk.follow(position));
      await Promise.resolve();
    }
    await vi.waitFor(() => expect(names(talk.stored)).toEqual([...whole, ...whole]));
    const third = await talk.app.start(say('3'), { contextId });
    pages.push(talk.follow(position));
    await third.outcome();
    const last = talk.stored.at(-1)?.meta.eventId;
    for (const page of pages) {
      await vi.waitFor(() => expect(page.events().at(-1)?.meta.eventId).toBe(last));
      const seen = page.events().filter(({ name }) => name !== queued);
      const all = talk.stored.map(({ meta }) => meta.eventId);
      const from = all.indexOf(seen[0]?.meta.eventId as string);
      // From the beginning of its run at the latest.
      expect(from).toBeLessThanOrEqual(3);
      expect(seen.map(({ meta }) => meta.eventId)).toEqual(all.slice(from));
    }
    // Later the store says it: from the event the run began with, and with nothing before that.
    expect(pages.at(-1)?.names()).toEqual([...whole, ...whole]);
  });

  test('goes on before the first event of the conversation when that is where its run began', async () => {
    const talk = await open();
    const [say1] = talk.stored;
    const page = talk.follow(`c/r1/~${say1?.meta.eventId}`);
    await until(page, ['say']);
    expect(page.frames[0]).toEqual({ id: 'c//' });
    talk.releaseAll();
    await until(page, whole);
  });

  test('gets a 404 with the position of a run that is not, or no longer, in it', async () => {
    const talk = await open();
    const second = talk.send('2');
    await until(second, [queued]);
    const position = second.lastEventId();
    const wrong = [
      talk.follow(position, { user: 'eve' }),
      talk.follow(position, { chat: 'd' }),
      talk.follow('c/r3/~1'),
      talk.follow('c/r2/~'),
    ];
    await talk.app.cancel('r2');
    // Nothing of it was stored, and it does not wait any more.
    wrong.push(talk.follow(position));
    for (const page of wrong) {
      expect(await page.done).toEqual({ error: 'position_not_found' });
      expect(page.status()).toBe(404);
    }
    const read = (after: string) =>
      talk.app.events({ contextId }, { after })[Symbol.asyncIterator]().next();
    await expect(read(position)).rejects.toMatchObject({ _tag: 'PositionNotFoundError' });
  });

  test('gets one also when the run is cancelled while its position is looked up', async () => {
    const talk = await open();
    const second = talk.send('2');
    await until(second, [queued]);
    let answer = (): void => {};
    const isAsked = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { readContext } = talk.store;
    vi.spyOn(talk.store, 'readContext').mockImplementation(async (...args) => {
      await isAsked;
      return readContext(...args);
    });
    const page = talk.follow(second.lastEventId());
    await vi.waitFor(() => expect(talk.store.readContext).toHaveBeenCalled());
    await talk.app.cancel('r2');
    answer();
    expect(await page.done).toEqual({ error: 'position_not_found' });
  });
});
