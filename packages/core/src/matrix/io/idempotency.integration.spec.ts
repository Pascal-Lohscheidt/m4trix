import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { WhenBusy } from '../agent-network/when-busy.js';
import { createTalk, names, Say, say, type Talk } from '../agent-network/when-busy.spec-helper.js';
import { ExpressEndpoint, type ExpressRequest } from './adapters/express-endpoint.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import { ExposeValidationError } from './expose-errors.js';
import { openPage, type Page } from './page.spec-helper.js';
import {
  type InteractiveProxyHandle,
  registerSSEStream,
  type SseProxyConsumerOptions,
} from './proxy-consumer.js';
import type { AcceptedRun } from './types.js';

/**
 * A request that is sent again with its `Idempotency-Key` gets the run of the first one, on an app,
 * whose requests share a plane, and with `network.expose`, where every request has one of its own.
 */

const cleanUps: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

type Sent = {
  readonly key?: string;
  /** `null`: the request names no conversation. */
  readonly chat?: string | null;
  readonly run?: string;
  readonly user?: string;
  readonly accept?: string;
  readonly body?: string;
};

type World = {
  /** None with `network.expose`. */
  readonly app: RunningNetwork | undefined;
  readonly api: InteractiveProxyHandle;
  readonly send: (text: string, sent?: Sent) => Page;
  readonly comeBack: (lastEventId: string) => Page;
};

const worldsOf = (name: 'app.expose' | 'network.expose') => {
  const open = async (talk: Talk, options: SseProxyConsumerOptions = {}): Promise<World> => {
    const consumer = registerSSEStream({
      ...(options.onRequest ? {} : { triggerEvents: [Say] }),
      auth: ({ request }) => {
        const user = request?.headers.get('x-user');
        return { allowed: true, ...(user && { principal: { id: user } }) };
      },
      ...options,
    });
    const app = name === 'app.expose' ? await talk.network.start() : undefined;
    const api = app ? app.expose(consumer) : talk.network.expose(consumer);
    const handler = FetchEndpoint.from(api, {
      requestToContextId: ({ url }) => new URL(url).searchParams.get('chat'),
      requestToRunId: ({ url }) => new URL(url).searchParams.get('run'),
    }).handler();
    const pages: Page[] = [];
    cleanUps.push(async () => {
      talk.releaseAll();
      for (const page of pages) page.leave();
      await app?.stop();
      await talk.expectNothingLeft();
    });
    const post = (
      query: Record<string, string>,
      headers: Record<string, string>,
      body?: string,
    ) => {
      const url = `http://test/api?${new URLSearchParams(query)}`;
      const page = openPage(handler, new Request(url, { method: 'POST', headers, body }));
      pages.push(page);
      return page;
    };
    return {
      app,
      api,
      send: (text, { key, chat = 'c', run, user, accept, body } = {}) =>
        post(
          { ...(chat !== null && { chat }), ...(run !== undefined && { run }) },
          {
            'content-type': 'application/json',
            ...(key !== undefined && { 'idempotency-key': key }),
            ...(user !== undefined && { 'x-user': user }),
            ...(accept !== undefined && { accept }),
          },
          body ?? JSON.stringify({ text }),
        ),
      comeBack: (lastEventId) => post({}, { 'last-event-id': lastEventId }),
    };
  };
  return [name, open] as const;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const whole = ['say', 'said', 'm4trix:run.completed'];
const runOf = (page: Page) => page.events()[0]?.meta.runId;
const idsOf = (page: Page) => page.frames.map(({ id }) => id);

describe.each([
  worldsOf('app.expose'),
  worldsOf('network.expose'),
])('%s: a request that is sent again with its Idempotency-Key', (_name, open) => {
  test('gets the stream of the run that goes on, from its first event on', async () => {
    const talk = createTalk();
    const { send } = await open(talk);
    const first = send('1', { key: 'k' });
    await vi.waitFor(() => expect(first.names()).toEqual(['say']));
    const second = send('1', { key: 'k' });
    await vi.waitFor(() => expect(second.names()).toEqual(['say']));

    talk.release('1');
    await Promise.all([first.done, second.done]);
    expect(first.names()).toEqual(whole);
    expect(second.events()).toEqual(first.events());
    expect(idsOf(second)).toEqual(idsOf(first));
    expect(talk.heard).toEqual(['1']);
    expect(talk.traced.begun).toHaveLength(1);
  });

  test('gets the stream of the run that is over, its end included', async () => {
    const talk = createTalk();
    talk.releaseAll();
    const { send } = await open(talk);
    const first = send('1', { key: 'k' });
    await first.done;
    await talk.expectNothingLeft();
    const second = send('1', { key: 'k' });
    await second.done;
    expect(second.names()).toEqual(whole);
    expect(second.events()).toEqual(first.events());
    expect(idsOf(second)).toEqual(idsOf(first));
    expect(talk.heard).toEqual(['1']);
  });

  test.each<[WhenBusy]>([
    ['queue'],
    ['reject'],
    ['interrupt'],
    ['parallel'],
  ])('waits together with the first one, and disturbs nobody (whenBusy: %s)', async (whenBusy) => {
    const talk = createTalk();
    let policy: WhenBusy = 'queue';
    const { send } = await open(talk, { whenBusy: () => policy as 'queue' });
    const busy = send('0');
    await vi.waitFor(() => expect(talk.heard).toEqual(['0']));
    const first = send('1', { key: 'k' });
    await vi.waitFor(() => expect(first.names()).toEqual(['m4trix:run.queued']));
    policy = whenBusy;
    const second = send('1', { key: 'k' });
    await vi.waitFor(() => expect(second.names()).toEqual(['m4trix:run.queued']));
    expect(second.frames[0]).toEqual({ id: expect.stringMatching(/^c\/[^/]+\/~/) });
    expect(second.frames[0]).toEqual(first.frames[0]);

    talk.releaseAll();
    await Promise.all([busy.done, first.done, second.done]);
    expect(busy.names()).toEqual(whole);
    expect(second.names()).toEqual(['m4trix:run.queued', ...whole]);
    expect(runOf(second)).toBe(runOf(first));
    expect(talk.heard).toEqual(['0', '1']);
    talk.expectOneAtATime();
  });

  test('ends nothing when its client leaves, and keeps the run going when the first one does', async () => {
    const talk = createTalk();
    const { send } = await open(talk, { reconnectWindow: 0 });
    const first = send('1', { key: 'k' });
    await vi.waitFor(() => expect(first.names()).toEqual(['say']));
    const [second, third] = [send('1', { key: 'k' }), send('1', { key: 'k' })];
    await vi.waitFor(() => expect([second.names(), third.names()]).toEqual([['say'], ['say']]));
    second.leave();
    first.leave();
    await Promise.all([first.done, second.done]);
    talk.release('1');
    await third.done;
    expect(third.names()).toEqual(whole);
  });

  test('has the key with or without quotes', async () => {
    const talk = createTalk();
    talk.releaseAll();
    const { send } = await open(talk);
    const pages = [send('1', { key: 'a"b\\c' })];
    await pages[0]?.done;
    pages.push(send('1', { key: '"a\\"b\\\\c"' }), send('1', { key: ' "a\\"b\\\\c" ' }));
    for (const { done } of pages) await done;
    expect(new Set(pages.map(runOf)).size).toBe(1);
    expect(talk.heard).toEqual(['1']);
  });

  test('has the key that the server makes of the event, before that of its header', async () => {
    const talk = createTalk();
    talk.releaseAll();
    const { send } = await open(talk, {
      idempotencyKey: (event) => {
        const { text } = event.payload as typeof Say.payload.Type;
        expect(event).toEqual({ name: 'say', payload: { text } });
        return text === 'none' ? undefined : text;
      },
    });
    const pages = [
      send('1', { key: 'a' }),
      send('1', { key: 'b' }),
      send('1'),
      send('2', { key: 'a' }),
      send('none', { key: 'a' }),
      send('none', { key: 'a' }),
      send('none'),
    ];
    for (const { done } of pages) await done;
    expect([...talk.heard].sort()).toEqual(['1', '2', 'none', 'none']);
    const [one, sameAsOne, withoutHeader, ...others] = pages.map(runOf);
    expect([sameAsOne, withoutHeader]).toEqual([one, one]);
    expect(new Set([one, ...others]).size).toBe(4);
  });

  test('has no key in common with what the server makes of an event', async () => {
    const talk = createTalk();
    talk.releaseAll();
    const { send } = await open(talk, {
      // As in the guide on approvals: a question is decided once, whatever its page sends.
      idempotencyKey: ({ payload }) => {
        const [what, id] = (payload as typeof Say.payload.Type).text.split(' ');
        return what === 'decide' ? `deploy:${id}` : undefined;
      },
    });
    const before = send('ask decoy', { key: 'deploy:7' });
    await before.done;
    const decided = send('decide 7');
    await decided.done;
    const again = send('decide 7', { key: 'deploy:7' });
    await again.done;
    const after = send('ask another', { key: 'deploy:7' });
    await after.done;
    expect(talk.heard).toEqual(['ask decoy', 'decide 7']);
    expect(decided.events()[0]).toMatchObject({ payload: { text: 'decide 7' } });
    expect(again.events()).toEqual(decided.events());
    expect(after.events()).toEqual(before.events());

    const other = send('ask decoy', { key: 'deploy:8', chat: null });
    await other.done;
    const inNone = send('decide 8', { chat: null });
    await inNone.done;
    expect(runOf(inNone)).not.toBe(runOf(other));
  });

  test('is checked like any other, but what the first one sent counts', async () => {
    const talk = createTalk();
    talk.releaseAll();
    const { send } = await open(talk);
    const first = send('1', { key: 'k' });
    await first.done;
    const wrong = send('', { key: 'k', body: '{"text":1}' });
    expect(await wrong.done).toMatchObject({ error: 'invalid_request' });
    expect(wrong.status()).toBe(400);
    const other = send('2', { key: 'k' });
    await other.done;
    expect(other.events()).toEqual(first.events());
  });

  test.each([
    ['is empty', '', /1 to 255/],
    ['is empty in its quotes', '""', /1 to 255/],
    ['is too long', 'k'.repeat(256), /1 to 255/],
  ])('is refused when the key %s', async (_what, key, message) => {
    const talk = createTalk();
    const { send } = await open(talk);
    const page = send('1', { key });
    expect(await page.done).toEqual({
      error: 'invalid_request',
      issues: [{ path: 'idempotencyKey', message: expect.stringMatching(message) }],
    });
    expect(page.status()).toBe(400);
    expect(talk.heard).toEqual([]);
  });

  test('is another one for another user, in another conversation, or without one', async () => {
    const talk = createTalk();
    talk.releaseAll();
    const { send } = await open(talk);
    const key = 'k';
    const sent: Sent[] = [
      { key },
      { key, user: 'ada' },
      { key, user: 'bob' },
      { key, chat: 'd' },
      { key, chat: null },
      { key, chat: null, user: 'ada' },
    ];
    const firsts = sent.map((one) => send('1', one));
    for (const { done } of firsts) await done;
    const seconds = sent.map((one) => send('1', one));
    for (const { done } of seconds) await done;
    expect(new Set(firsts.map(runOf)).size).toBe(sent.length);
    expect(seconds.map(runOf)).toEqual(firsts.map(runOf));
    expect(seconds.map((page) => page.names())).toEqual(sent.map(() => whole));
    expect(talk.heard).toHaveLength(sent.length);
  });

  test('may name the id of its run, which another key does not get', async () => {
    const talk = createTalk();
    const { send } = await open(talk);
    const first = send('1', { key: 'k', run: 'r1' });
    await vi.waitFor(() => expect(first.names()).toEqual(['say']));
    const second = send('1', { key: 'k', run: 'r1' });
    await vi.waitFor(() => expect(second.names()).toEqual(['say']));
    for (const key of ['other', undefined]) {
      const refused = send('1', { key, run: 'r1' });
      expect(await refused.done).toMatchObject({ error: 'run_id_in_use' });
      expect(refused.status()).toBe(409);
    }
    talk.releaseAll();
    await Promise.all([first.done, second.done]);
    const third = send('1', { key: 'k', run: 'r1' });
    await third.done;
    expect(third.names()).toEqual(whole);
    const late = send('1', { key: 'other', run: 'r1' });
    expect(await late.done).toMatchObject({ error: 'run_id_in_use' });
    expect(talk.heard).toEqual(['1']);
  });

  test('begins its run when the first one was refused', async () => {
    const talk = createTalk();
    const { send } = await open(talk, { whenBusy: 'reject' });
    const busy = send('0');
    await vi.waitFor(() => expect(talk.heard).toEqual(['0']));
    const refused = send('1', { key: 'k' });
    expect(await refused.done).toMatchObject({ error: 'conversation_busy' });
    talk.releaseAll();
    await busy.done;
    const again = send('1', { key: 'k' });
    await again.done;
    expect(again.names()).toEqual(whole);
    expect(talk.heard).toEqual(['0', '1']);
  });

  test('twenty at once are one run', async () => {
    const talk = createTalk();
    talk.releaseAll();
    const { send } = await open(talk);
    const pages = Array.from({ length: 20 }, () => send('1', { key: 'k', chat: null }));
    for (const { done } of pages) await done;
    expect(new Set(pages.map(runOf)).size).toBe(1);
    for (const page of pages) expect(page.names()).toEqual(whole);
    expect(talk.heard).toEqual(['1']);
  });

  describe('when onRequest begins its runs', () => {
    const beginning =
      (...texts: string[]): NonNullable<SseProxyConsumerOptions['onRequest']> =>
      ({ emitStartEvent }) => {
        for (const text of texts) emitStartEvent({ runId: `r-${text}`, event: say(text) });
      };

    test('all of them are those of the first request, whose key they share', async () => {
      const talk = createTalk();
      const { send } = await open(talk, { onRequest: beginning('1', '2') });
      const first = send('', { key: 'k', chat: null });
      await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
      const second = send('', { key: 'k', chat: null });
      await vi.waitFor(() => expect(second.names()).toEqual(['say']));
      second.leave();
      await second.done;
      talk.release('1');
      await first.done;
      expect(first.names()).toEqual(whole);
      expect(runOf(second)).toBe('r-1');
      expect(talk.heard).toEqual(['1', '2']);
      const third = send('', { key: 'k', chat: null });
      await third.done;
      expect(third.events()).toEqual(first.events());
    });

    test('two of its events with one key are one run', async () => {
      const talk = createTalk();
      talk.releaseAll();
      const { send } = await open(talk, {
        onRequest: beginning('1', '2'),
        idempotencyKey: () => 'k',
      });
      const page = send('');
      await page.done;
      expect(page.names()).toEqual(whole);
      expect(talk.heard).toEqual(['1']);
    });

    test('one that is new goes on without the stream, which is about the other', async () => {
      const talk = createTalk();
      const { send } = await open(talk, {
        onRequest: ({ payload, emitStartEvent }) => {
          for (const text of payload as unknown as string[])
            emitStartEvent({ event: say(text), runId: text });
        },
        idempotencyKey: (event) => (event.payload as typeof Say.payload.Type).text,
        whenBusy: 'parallel',
      });
      const first = send('', { body: '["1"]' });
      await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
      const second = send('', { body: '["1","2"]' });
      await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
      talk.release('1');
      await Promise.all([first.done, second.done]);
      expect(second.events()).toEqual(first.events());
      expect(talk.atWork).toEqual(new Set(['2']));
      talk.release('2');
      await vi.waitFor(() => expect(talk.traced.ended).toHaveLength(2));
      expect(talk.stored.filter(({ name }) => name === 'said')).toHaveLength(2);
    });

    test('nothing begins any more once it has failed', async () => {
      const talk = createTalk();
      const { api, send } = await open(talk, {
        onRequest: ({ payload, emitStartEvent }) => {
          emitStartEvent({ event: say('1') });
          if (payload === ('fail' as never)) throw new ExposeValidationError([]);
        },
      });
      expect(api).toBeDefined();
      const failed = [
        send('', { key: 'k', body: '"fail"' }),
        send('', { key: 'k', body: '"fail"' }),
      ];
      for (const { done } of failed) await done;
      expect(failed.map((page) => page.status())).toEqual([400, 400]);
      await talk.expectNothingLeft();
      talk.releaseAll();
      const page = send('', { key: 'k', body: '"go"' });
      await page.done;
      expect(page.status()).toBe(200);
    });

    test('gets the ids that its run will have', async () => {
      const talk = createTalk();
      talk.releaseAll();
      const { send } = await open(talk, {
        onRequest: ({ req: { runId, contextId }, emitStartEvent }) =>
          emitStartEvent({ runId, contextId, event: say(`${contextId}/${runId}`) }),
      });
      const pages = [send('', { key: 'k', chat: null }), send('', { key: 'k', chat: null })];
      for (const { done } of pages) await done;
      const { runId, contextId } = pages[0]?.events()[0]?.meta ?? {};
      expect(talk.heard).toEqual([`${contextId}/${runId}`]);
      expect(pages.map(runOf)).toEqual([runId, runId]);
    });
  });
});

test.each([
  'c',
  null,
])('a start of the app has no key in common with a request (chat: %s)', async (chat) => {
  const talk = createTalk();
  talk.releaseAll();
  const [, open] = worldsOf('app.expose');
  const { app, send } = await open(talk);
  const start = async (text: string) => {
    const run = await app?.start(say(text), {
      ...(chat !== null && { contextId: chat }),
      idempotencyKey: 'k',
    });
    await run?.outcome();
    return run;
  };
  const sent = send('1', { key: 'k', chat });
  await sent.done;
  const started = await start('2');
  expect(started?.duplicate).toBe(false);
  const again = send('3', { key: 'k', chat });
  await again.done;
  expect(again.events()).toEqual(sent.events());
  const startedAgain = await start('4');
  expect([startedAgain?.duplicate, startedAgain?.runId]).toEqual([true, started?.runId]);
  expect(talk.heard).toEqual(['1', '2']);
});

describe('a request for JSON that is sent again with its Idempotency-Key', () => {
  const accept = 'application/json';
  test('gets the answer that the first one got', async () => {
    const talk = createTalk();
    const [, open] = worldsOf('app.expose');
    const { send, comeBack } = await open(talk);
    const first = send('1', { key: 'k', accept, chat: null });
    const accepted = (await first.done) as AcceptedRun;
    const again = [send('1', { key: 'k', accept, chat: null })];
    expect(await again[0]?.done).toEqual(accepted);
    talk.releaseAll();
    const page = comeBack(accepted.lastEventId);
    await page.done;
    expect(page.names()).toEqual(whole.slice(1));
    again.push(send('1', { key: 'k', accept, chat: null }));
    expect(await again[1]?.done).toEqual(accepted);
    expect(again.map(({ status }) => status())).toEqual([202, 202]);
    expect(talk.heard).toEqual(['1']);
  });

  test.each([
    ['an id of its own', 'r'],
    ['an id that the server makes', undefined],
  ])(
    'is not told that it is stored while the store is away, with %s',
    async (_, run) => {
      let isAway = true;
      const talk = createTalk({
        setup: { storeTimeout: '40 millis' },
        beforeAppend: () => (isAway ? new Promise<void>(() => {}) : undefined),
      });
      talk.releaseAll();
      const [, open] = worldsOf('app.expose');
      const { send } = await open(talk);
      const answers: string[] = [];
      /** Sends it as a page does that hears nothing good: until it is accepted. */
      const sendUntilAccepted = async () => {
        for (;;) {
          const page = send('1', { key: 'k', accept, run });
          const wasAway = isAway;
          const isAccepted = await page.done.then(
            () => page.status() === 202,
            () => false,
          );
          answers.push(`${isAccepted ? 'accepted' : 'failed'}, ${talk.stored.length} stored`);
          if (isAccepted || !wasAway) return page;
          await sleep(7);
        }
      };
      const pages = [sendUntilAccepted(), sendUntilAccepted(), sendUntilAccepted()];
      await sleep(600);
      expect(new Set(answers)).toEqual(new Set(['failed, 0 stored']));
      isAway = false;
      const accepted = await Promise.all(pages);
      expect(accepted.map(({ status }) => status())).toEqual([202, 202, 202]);
      await talk.expectNothingLeft();
      expect(names(talk.stored)).toEqual(whole);
    },
    20_000,
  );
});

test('an Express request has its key in a header, too', async () => {
  const talk = createTalk();
  talk.releaseAll();
  const app = await talk.network.start();
  cleanUps.push(() => app.stop());
  const api = app.expose(registerSSEStream({ triggerEvents: [Say] }));
  const handler = ExpressEndpoint.from(api, { requestToRunId: () => null }).handler();
  const send = async (): Promise<string> => {
    let text = '';
    const res = {
      setHeader: () => {},
      status: () => res,
      write: (chunk: Uint8Array) => {
        text += new TextDecoder().decode(chunk);
      },
      send: () => {},
      end: () => {},
    };
    const headers = { 'content-type': 'application/json', 'idempotency-key': '"k"' };
    const req = { on: () => {}, method: 'POST', headers, body: { text: '1' } };
    await handler(req as ExpressRequest, res);
    return text;
  };
  const first = await send();
  expect(first).toContain('event: said');
  expect(await send()).toBe(first);
  expect(talk.heard).toEqual(['1']);
});

test('the function for the key gets one of the trigger events', () => {
  registerSSEStream({
    triggerEvents: [Say],
    idempotencyKey: (event) => {
      expectTypeOf(event.name).toEqualTypeOf<'say'>();
      return event.payload.text;
    },
  });
});
