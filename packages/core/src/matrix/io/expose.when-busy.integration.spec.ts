import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { ConversationBusyError } from '../agent-network/run-errors.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { WhenBusy } from '../agent-network/when-busy.js';
import { createTalk, Say, say, type Talk } from '../agent-network/when-busy.spec-helper.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import { sseEventId } from './expose.js';
import { openPage, type Page } from './page.spec-helper.js';
import {
  type InteractiveProxyHandle,
  registerCustomProxy,
  registerSSEStream,
  type SseProxyConsumerOptions,
  type SseProxyHandle,
} from './proxy-consumer.js';

/**
 * One run at a time in a conversation, over HTTP: for an app, whose requests share a plane, and for
 * `network.expose`, where every request has one of its own.
 */

const cleanUps: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

const url = (params: Record<string, string>): string =>
  `http://test/api?${new URLSearchParams(params)}`;

const paramOf = (request: Request, name: string): string =>
  new URL(request.url).searchParams.get(name) ?? crypto.randomUUID();

type World = {
  readonly api: SseProxyHandle;
  readonly send: (
    text: string,
    options?: { contextId?: string; runId?: string; user?: string; signal?: AbortSignal },
  ) => Page;
  readonly comeBack: (lastEventId: string, user?: string) => Page;
  readonly stop: (runId: string) => Promise<Response>;
  readonly app: RunningNetwork | undefined;
};

const worlds: ReadonlyArray<
  [string, (talk: Talk, options: SseProxyConsumerOptions) => Promise<World>]
> = (['app.expose', 'network.expose'] as const).map((name) => [
  name,
  async (talk, options) => {
    const consumer = registerSSEStream({
      triggerEvents: [Say],
      auth: ({ request }) => {
        const user = request?.headers.get('x-user');
        return { allowed: true, ...(user && { principal: { id: user } }) };
      },
      ...options,
    });
    const app = name === 'app.expose' ? await talk.network.start() : undefined;
    if (app) cleanUps.push(() => app.stop());
    const api = app ? app.expose(consumer) : talk.network.expose(consumer);
    const endpoint = FetchEndpoint.from(api, {
      requestToContextId: (request) => paramOf(request, 'chat'),
      requestToRunId: (request) => paramOf(request, 'run'),
    });
    const handler = endpoint.handler();
    const headers = (user: string | undefined) => ({ ...(user && { 'x-user': user }) });
    const pages: Page[] = [];
    const open = (request: Request, signal?: AbortSignal): Page => {
      const page = openPage(handler, request, signal);
      pages.push(page);
      return page;
    };
    cleanUps.unshift(async () => {
      talk.releaseAll();
      for (const page of pages) page.leave();
    });
    return {
      api,
      app,
      send: (text, { contextId = 'c', runId, user, signal } = {}) =>
        open(
          new Request(url({ chat: contextId, ...(runId && { run: runId }) }), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers(user) },
            body: JSON.stringify({ text }),
          }),
          signal,
        ),
      comeBack: (lastEventId, user) =>
        open(
          new Request(url({}), {
            method: 'POST',
            headers: { 'Last-Event-ID': lastEventId, ...headers(user) },
          }),
        ),
      stop: (runId) => endpoint.cancelHandler()(new Request(url({ runId }), { method: 'DELETE' })),
    };
  },
]);

const whole = ['say', 'said', 'm4trix:run.completed'];

describe.each(worlds)('%s: a request for a conversation that is busy', (_name, open) => {
  const withFirst = async (
    options: SseProxyConsumerOptions = {},
    talkOptions?: Parameters<typeof createTalk>[0],
  ) => {
    const talk = createTalk(talkOptions);
    const world = await open(talk, options);
    const first = world.send('1', { runId: 'r1' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
    return { ...talk, ...world, first };
  };

  test('waits: its stream is open at once, and says where it stands', async () => {
    const talk = await withFirst();
    const second = talk.send('2', { runId: 'r2' });
    await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
    expect(second.status()).toBe(200);
    // Its position comes first of all: before the event it begins with, which is not stored yet.
    expect(second.frames[0]).toEqual({ id: expect.stringMatching(/^c\/r2\/~/) });
    expect(second.lastEventId()).toBe(second.frames[0]?.id);
    expect(second.events()[0]).toMatchObject({
      name: 'm4trix:run.queued',
      payload: { position: 1 },
      meta: { runId: 'r2', contextId: 'c' },
    });
    expect(talk.runsStored()).toEqual(['r1']);

    talk.releaseAll();
    await second.done;
    await talk.first.done;
    expect(talk.first.names()).toEqual(whole);
    expect(second.names()).toEqual(['m4trix:run.queued', ...whole]);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });

  test('ten at once take turns', async () => {
    const talk = await withFirst();
    const pages: Page[] = [];
    for (let i = 2; i <= 10; i++) {
      pages.push(talk.send(`${i}`, { runId: `r${i}` }));
      await vi.waitFor(() => expect(talk.network.getRunRegistry().has(`r${i}`)).toBe(true));
    }
    await vi.waitFor(() => expect(pages.at(-1)?.positions()).toEqual([9]));
    talk.releaseAll();
    await Promise.all(pages.map(({ done }) => done));
    expect(talk.heard).toEqual(Array.from({ length: 10 }, (_, i) => `${i + 1}`));
    expect(pages.at(-1)?.positions()).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });

  test("is a 409 with 'reject', and nothing of it is left", async () => {
    const talk = await withFirst({ whenBusy: 'reject' });
    const refused = talk.send('2', { runId: 'r2' });
    expect(await refused.done).toEqual({ error: 'conversation_busy', runId: 'r1' });
    expect(refused.status()).toBe(409);
    expect(talk.network.getRunRegistry().has('r2')).toBe(false);
    // Another user has another conversation under that id.
    const other = talk.send('other', { user: 'alice' });
    await vi.waitFor(() => expect(talk.heard).toContain('other'));
    talk.releaseAll();
    await Promise.all([talk.first.done, other.done]);
    const again = talk.send('2', { runId: 'r2' });
    await again.done;
    expect(again.names()).toEqual(whole);
    await talk.expectNothingLeft();
  });

  test("ends the run that goes on with 'interrupt'", async () => {
    const talk = await withFirst({ whenBusy: 'interrupt' });
    const second = talk.send('2');
    talk.release('2');
    await second.done;
    await talk.first.done;
    expect(talk.first.events().at(-1)).toMatchObject({
      name: 'm4trix:run.cancelled',
      payload: { reason: 'interrupted' },
    });
    expect(second.names().slice(-3)).toEqual(whole);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });

  test("goes on next to it with 'parallel'", async () => {
    const talk = await withFirst({ whenBusy: 'parallel' });
    const second = talk.send('2');
    await vi.waitFor(() => expect([...talk.atWork]).toEqual(['1', '2']));
    talk.releaseAll();
    await second.done;
    expect(second.names()).toEqual(whole);
  });

  test('has the whenBusy of the stream before that of the network', async () => {
    const asked = vi.fn((): 'parallel' => 'parallel');
    const talk = await withFirst({ whenBusy: asked }, { setup: { whenBusy: 'reject' } });
    talk.send('2');
    await vi.waitFor(() => expect([...talk.atWork]).toEqual(['1', '2']));
    expect(asked).toHaveBeenCalledTimes(2);
    expect(asked).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'say', payload: { text: '2' } }),
    );
  });

  test('says that it waits on every stream of it, also one that is for some events only', async () => {
    const talk = await withFirst({ events: ['said'] });
    const second = talk.send('2');
    await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
    talk.releaseAll();
    await second.done;
    expect(second.names()).toEqual(['m4trix:run.queued', 'said', 'm4trix:run.completed']);
  });

  test('is cancelled by a stop request; its stream says so', async () => {
    const talk = await withFirst();
    const second = talk.send('2', { runId: 'r2' });
    await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
    expect((await talk.stop('r2')).status).toBe(200);
    await second.done;
    expect(second.events().at(-1)).toMatchObject({
      name: 'm4trix:run.cancelled',
      payload: { reason: 'requested' },
    });
    expect((await talk.stop('r2')).status).toBe(404);
    talk.releaseAll();
    await talk.first.done;
    expect(talk.runsStored()).toEqual(['r1']);
    await talk.expectNothingLeft();
  });

  test('is cancelled when nobody reads its stream for the reconnectWindow', async () => {
    const talk = await withFirst({ reconnectWindow: 20 });
    const second = talk.send('2', { runId: 'r2' });
    await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
    second.leave();
    await vi.waitFor(() => expect(talk.network.getRunRegistry().has('r2')).toBe(false));
    talk.releaseAll();
    await talk.first.done;
    expect(talk.runsStored()).toEqual(['r1']);
    await talk.expectNothingLeft();
  });

  test('is cancelled at once with a reconnectWindow of 0', async () => {
    const controller = new AbortController();
    const talk = await withFirst({ reconnectWindow: 0 });
    const second = talk.send('2', { runId: 'r2', signal: controller.signal });
    await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
    controller.abort();
    await vi.waitFor(() => expect(talk.network.getRunRegistry().has('r2')).toBe(false));
  });

  describe('when its client comes back', () => {
    /** The second request, whose client is gone, with the positions it got. */
    const withLost = async (options: SseProxyConsumerOptions = {}) => {
      const talk = await withFirst(options);
      const second = talk.send('2', { runId: 'r2' });
      await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
      second.leave();
      const position = second.lastEventId();
      expect(position).toMatch(/^c\/r2\/~/);
      return { ...talk, position };
    };

    test('while it waits: it sees that, and then all of it', async () => {
      const talk = await withLost();
      const back = talk.comeBack(talk.position);
      await vi.waitFor(() => expect(back.positions()).toEqual([1]));
      expect(back.frames[0]?.id).toBe(talk.position);
      talk.releaseAll();
      await back.done;
      expect(back.names()).toEqual(['m4trix:run.queued', ...whole]);
      expect(back.events().map(({ meta }) => meta.runId)).toEqual(Array(4).fill('r2'));
      expect(new Set(talk.runsStored())).toEqual(new Set(['r1', 'r2']));
    });

    test('once it has begun: with its start event, which it did not get', async () => {
      const talk = await withLost();
      talk.release('1');
      await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
      const back = talk.comeBack(talk.position);
      await vi.waitFor(() => expect(back.names()).toEqual(['say']));
      talk.release('2');
      await back.done;
      expect(back.names()).toEqual(whole);
      // The position of the start event is after it, like that of any event.
      const later = talk.comeBack(talk.position.replace('~', ''));
      await later.done;
      expect(later.names()).toEqual(['said', 'm4trix:run.completed']);
    });

    test('in the moment it begins, however that falls: everything once, in order', async () => {
      for (let i = 0; i < 20; i++) {
        const talk = await withLost();
        talk.releaseAll();
        for (let tick = 0; tick < i; tick++) await Promise.resolve();
        const back = talk.comeBack(talk.position);
        await back.done;
        const seen = back.names();
        expect(seen[0] === 'm4trix:run.queued' ? seen.slice(1) : seen).toEqual(whole);
      }
    });

    test('for somebody else, or with a position there never was: a 404', async () => {
      const talk = await withLost();
      const wrong = [
        talk.comeBack(talk.position, 'eve'),
        talk.comeBack(talk.position.replace('c/', 'd/')),
        talk.comeBack(`c/r2/~${crypto.randomUUID()}`),
        talk.comeBack('c/r2/~'),
        talk.comeBack('c/r3/~1'),
      ];
      for (const page of wrong) {
        expect(await page.done).toEqual({ error: 'run_not_found' });
        expect(page.status()).toBe(404);
      }
    });
  });

  test('a second run of one request goes on next to the first, whatever whenBusy says', async () => {
    const talk = createTalk({ setup: { whenBusy: 'reject' } });
    const world = await open(talk, {
      triggerEvents: undefined,
      onRequest: ({ emitStartEvent }) => {
        emitStartEvent({ runId: 'a', event: say('1') });
        emitStartEvent({ runId: 'b', event: say('2') });
      },
    });
    const page = world.send('unused');
    await vi.waitFor(() => expect([...talk.atWork]).toEqual(['1', '2']));
    talk.releaseAll();
    await page.done;
    expect(page.names()).toEqual(whole);
    await talk.expectNothingLeft();
  });

  test.each([
    'queue',
    'interrupt',
  ] as const)('the runs of one request have one turn (%s): they wait for that, and go on together', async (whenBusy) => {
    const talk = await withFirst({
      whenBusy,
      triggerEvents: undefined,
      onRequest: ({ emitStartEvent, payload }) => {
        const { text } = payload as { text: string };
        emitStartEvent({ event: say(text) });
        if (text === '2') emitStartEvent({ runId: 'b', event: say('3') });
      },
    });
    const both = talk.send('2', { runId: 'a' });
    await vi.waitFor(() => expect(both.names()[0]).toBe('m4trix:run.queued'));
    expect(both.status()).toBe(200);
    talk.release('1');
    await talk.first.done;
    await vi.waitFor(() => expect([...talk.atWork]).toEqual(['2', '3']));
    talk.releaseAll();
    await both.done;
    expect(both.names()).toEqual(['m4trix:run.queued', ...whole]);
    await talk.expectNothingLeft();
    const ids = talk.stored.map(({ meta }) => meta.runId);
    // Nothing of theirs is in the middle of the run that went on.
    expect(ids.lastIndexOf('r1')).toBeLessThan(ids.indexOf('a'));
    expect(talk.runsStored()).toEqual(['r1', 'a', 'b']);
  });

  test('a request of which one run is refused is refused, and its other one is cancelled', async () => {
    const talk = await withFirst({
      triggerEvents: undefined,
      whenBusy: 'reject',
      onRequest: ({ emitStartEvent, payload }) => {
        const { text } = payload as { text: string };
        if (text === '1') return emitStartEvent({ event: say(text) });
        emitStartEvent({ runId: 'free', contextId: 'free', event: say('2') });
        emitStartEvent({ runId: 'busy', event: say('3') });
      },
    });
    const page = talk.send('both');
    expect(await page.done).toEqual({ error: 'conversation_busy', runId: 'r1' });
    await vi.waitFor(() => expect(talk.network.getRunRegistry().has('free')).toBe(false));
    expect(talk.heard).not.toContain('3');
  });
});

describe('app.expose', () => {
  const [[, open]] = worlds as [(typeof worlds)[number]];

  test('a request that wants no stream is answered while its runs wait for their turn', async () => {
    const talk = createTalk();
    const world = await open(talk, {
      triggerEvents: undefined,
      onRequest: ({ emitStartEvent }) => {
        emitStartEvent({ runId: 'a', event: say('2') });
        emitStartEvent({ runId: 'b', event: say('3') });
      },
    });
    const app = world.app as RunningNetwork;
    const first = await app.start(say('1'), { contextId: 'c' });
    const accepted = await world.api.startRun?.({ contextId: 'c' });
    expect(accepted).toMatchObject({ runId: 'a', contextId: 'c' });
    const waiting = talk.network
      .getRunPlaces()
      .waitingIn({ namespace: 'anonymous', contextId: 'c' });
    expect(waiting.map(({ meta }) => meta.runId)).toEqual(['a', 'b']);
    // The one that is stopped takes the other one's turn from nobody.
    expect(await app.cancel('a')).toBe(true);
    talk.releaseAll();
    await first.outcome();
    await talk.expectNothingLeft();
    expect(talk.heard).toEqual(['1', '3']);
    talk.expectOneAtATime();
  });

  test('a client that comes back to a run cancelled before it began sees its end', async () => {
    const talk = createTalk();
    const world = await open(talk, {});
    world.send('1');
    await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
    const second = world.send('2', { runId: 'r2' });
    await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
    const position = second.lastEventId();
    second.leave();
    await world.app?.cancel('r2');
    await vi.waitFor(() => expect(talk.network.getRunRegistry().has('r2')).toBe(false));
    const back = world.comeBack(position);
    await back.done;
    expect(back.events()).toEqual([
      {
        name: 'm4trix:run.cancelled',
        payload: { reason: 'requested' },
        meta: expect.objectContaining({ runId: 'r2', contextId: 'c' }),
      },
    ]);
    expect(await world.comeBack(position, 'eve').done).toEqual({ error: 'run_not_found' });
  });

  test('publish of the handle goes by its whenBusy', async () => {
    const talk = createTalk();
    const { app } = await open(talk, {});
    const handle = (whenBusy: WhenBusy | undefined) =>
      (app as RunningNetwork).expose(registerSSEStream({ whenBusy }));
    const meta = (runId?: string) => ({ meta: { contextId: 'c', ...(runId && { runId }) } });
    expect(await handle(undefined).publish(say('1'), meta('r1'))).toBe(true);
    await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
    await expect(handle('reject').publish(say('2'), meta())).rejects.toMatchObject({
      _tag: 'ConversationBusyError',
      runId: 'r1',
    });
    const waiting = handle(undefined).publish(say('3'), meta());
    // A conversation of its own is never busy.
    expect(await handle('reject').publish(say('4'))).toBe(true);
    expect(await handle('parallel').publish(say('5'), meta())).toBe(true);
    talk.releaseAll();
    expect(await waiting).toBe(true);
    await vi.waitFor(() => expect(talk.heard).toEqual(['1', '4', '5', '3']));
    await talk.expectNothingLeft();
  });

  test('publishInbound of a custom proxy goes by that of the network', async () => {
    const talk = createTalk({ setup: { whenBusy: 'reject' } });
    const { app } = await open(talk, {});
    let inbound: ((text: string, runId: string) => Promise<boolean>) | undefined;
    (app as RunningNetwork).expose(
      registerCustomProxy({
        kind: 'sse',
        options: {},
        expose: (ctx) => {
          inbound = (text, runId) =>
            ctx.publishInbound({
              name: 'say',
              payload: { text },
              meta: { runId, contextId: 'c' },
            });
          return { protocol: 'sse' } as InteractiveProxyHandle;
        },
      }),
    );
    expect(await inbound?.('1', 'r1')).toBe(true);
    await expect(inbound?.('2', 'r2')).rejects.toBeInstanceOf(ConversationBusyError);
  });
});

test('a position is that of an event, or the one before it', () => {
  const meta = { contextId: 'a/b', runId: 'r~1', eventId: '~e' };
  // An id that begins like the position before an event is another one.
  expect(sseEventId(meta)).toBe('a%2Fb/r~1/%7Ee');
});

test('the option, and what is wrong with it is told at once', () => {
  expectTypeOf<SseProxyConsumerOptions['whenBusy']>().toEqualTypeOf<WhenBusy | undefined>();
  const wrong = 'wait' as WhenBusy;
  expect(() => createTalk().network.expose(registerSSEStream({ whenBusy: wrong }))).toThrow(
    'registerSSEStream: whenBusy must be one of',
  );
});
