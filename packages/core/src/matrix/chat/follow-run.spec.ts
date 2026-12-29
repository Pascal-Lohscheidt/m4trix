// @vitest-environment node
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { ChatError } from './chat-error.js';
import { type FollowedEvent, type FollowRunOptions, followRun } from './follow-run.js';
import { userMessage } from './page-events.js';
import {
  type Asked,
  answering,
  begun,
  completed,
  cutOff,
  durable,
  event,
  lostAfter,
  openAnswer,
  positionOf,
  stream,
  transient,
} from './sse-server.spec-helper.js';

const url = '/api/chat?chat=42';
const start = userMessage('Hi');
const json = (status: number, body: unknown) => Response.json(body, { status });

const one = event('one');
const two = event('two');
const three = event('three');

/** What a server says first of a run that waits for its turn. */
const waiting = 'id: chat/run-1/~start\n\n';
const queued = event('m4trix:run.queued', { position: 1 }, { eventId: undefined });
const cancelled = (reason: string) => event('m4trix:run.cancelled', { reason });

const keysOf = (asked: ReadonlyArray<Asked>) =>
  asked.map(({ headers }) => headers['idempotency-key']);

/** Reads to the end. The time between two tries passes at once. */
async function read(options: FollowRunOptions) {
  const events: FollowedEvent[] = [];
  let ended: { error?: unknown } | undefined;
  const reading = (async () => {
    for await (const it of followRun(url, options)) events.push(it);
  })().then(
    () => {
      ended = {};
    },
    (error: unknown) => {
      ended = { error };
    },
  );
  while (!ended) await vi.advanceTimersToNextTimerAsync();
  await reading;
  return { events, names: events.map(({ name }) => name), error: ended.error };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('followRun', () => {
  test('sends the start event and gives the events of the run, the last one its end', async () => {
    const { fetch, asked } = answering(
      stream(begun, durable(one), transient(event('delta')), durable(completed), durable(three)),
    );
    const { events, error } = await read({ start, fetch });

    expect(error).toBeUndefined();
    expect(events).toEqual([
      { ...one, lastEventId: positionOf(one) },
      { ...event('delta'), lastEventId: positionOf(one) },
      { ...completed, lastEventId: positionOf(completed) },
    ]);
    expect(asked).toMatchObject([
      { url, method: 'POST', body: start, headers: { 'content-type': 'application/json' } },
    ]);
    expectTypeOf<ReturnType<typeof followRun>>().toExtend<AsyncIterable<FollowedEvent>>();
  });

  test('sends nothing before it is read', async () => {
    const { fetch, asked } = answering(stream(durable(completed)));
    const events = followRun(url, { start, fetch });
    expect(asked).toEqual([]);
    await events.next();
    expect(asked).toHaveLength(1);
    await events.return();
  });

  test('goes on after a position without starting anything', async () => {
    const { fetch, asked } = answering(stream(durable(two), durable(completed)));
    const { names } = await read({ start, lastEventId: positionOf(one), fetch });

    expect(names).toEqual(['two', completed.name]);
    expect(asked).toMatchObject([{ headers: { 'last-event-id': positionOf(one) } }]);
    expect(asked[0]?.body).toBeUndefined();
  });

  test('ends at once when the request began no run', async () => {
    const { fetch } = answering(new Response(null, { status: 204 }));
    expect(await read({ start, fetch })).toEqual({ events: [], names: [], error: undefined });
  });

  test('skips what is no event', async () => {
    const { fetch } = answering(
      stream(begun, 'data: hello\n\ndata: null\n\ndata: {"a":1}\n\n', durable(completed)),
    );
    expect((await read({ start, fetch })).names).toEqual([completed.name]);
  });

  test('reads characters that the network cut in two', async () => {
    const answer = openAnswer();
    const bytes = new TextEncoder().encode(durable(event('one', { text: 'äöü 🙂 €' })));
    answer.send(...Array.from(bytes, (_, at) => bytes.slice(at, at + 1)), durable(completed));
    const { fetch } = answering(answer.response);
    expect((await read({ start, fetch })).events[0]?.payload).toEqual({ text: 'äöü 🙂 €' });
  });

  describe('when the connection is lost', () => {
    test('goes on after the last whole event, and sends the start event only once', async () => {
      const { fetch, asked } = answering(
        lostAfter(begun, durable(one), durable(two).slice(0, -5)),
        new TypeError('offline'),
        json(502, {}),
        json(500, {}),
        stream(durable(two)),
        stream(durable(three), durable(completed)),
      );
      const { names, error } = await read({ start, fetch });

      expect(error).toBeUndefined();
      expect(names).toEqual(['one', 'two', 'three', completed.name]);
      expect(asked.map(({ headers }) => headers['last-event-id'])).toEqual([
        undefined,
        ...Array(4).fill(positionOf(one)),
        positionOf(two),
      ]);
      expect(asked.filter(({ body }) => body !== undefined)).toHaveLength(1);
    });

    test('goes on when all it heard is that the run began', async () => {
      const { fetch, asked } = answering(lostAfter(begun), stream(durable(completed)));
      expect((await read({ start, fetch })).names).toEqual([completed.name]);
      expect(asked[1]?.headers['last-event-id']).toBe('chat/run-1/start');
    });

    test.each([
      ['the answer', new TypeError('offline')],
      ['the first byte', lostAfter()],
      ['the end of the first frame', lostAfter(begun.slice(0, -1))],
      ['a gateway had one from the server', json(504, {})],
    ])('before %s, it sends the start event again, with the same key', async (_name, answer) => {
      const { fetch, asked } = answering(answer, stream(begun, durable(one), durable(completed)));
      const { names, error } = await read({ start, fetch });
      expect(error).toBeUndefined();
      expect(names).toEqual(['one', completed.name]);
      expect(asked.map(({ body }) => body)).toEqual([start, start]);
      const [key] = keysOf(asked);
      expect(key).toMatch(/^[0-9a-f]{32}$/);
      expect(keysOf(asked)).toEqual([key, key]);
    });

    test('has a key for each run, and takes that of the page', async () => {
      const { fetch, asked } = answering(
        ...Array.from({ length: 4 }, () => () => stream(durable(completed))),
      );
      for (const headers of [undefined, undefined, { 'idempotency-key': 'mine' }]) {
        await read({ start, fetch, headers });
      }
      await read({ lastEventId: positionOf(one), fetch });
      const [first, second, ...others] = keysOf(asked);
      expect(first).not.toBe(second);
      // Who goes on with a run starts nothing.
      expect(others).toEqual(['mine', undefined]);
    });

    test('does not send it again when events came without a position', async () => {
      const { fetch, asked } = answering(lostAfter(transient(one)));
      const { names, error } = await read({ start, fetch });
      expect(names).toEqual(['one']);
      expect(error).toMatchObject({ kind: 'disconnected' });
      expect(asked).toHaveLength(1);
    });

    test('says so when the server refuses it the second time', async () => {
      const { fetch, asked } = answering(new TypeError('offline'), json(403, {}));
      expect((await read({ start, fetch })).error).toMatchObject({ kind: 'refused', status: 403 });
      expect(asked).toHaveLength(2);
    });

    test('sends it again to a server that stopped and says that it began nothing', async () => {
      const { fetch, asked } = answering(
        json(503, { error: 'network_stopped' }),
        stream(begun, durable(completed)),
      );
      expect((await read({ start, fetch })).names).toEqual([completed.name]);
      expect(asked.map(({ body }) => body)).toEqual([start, start]);
    });

    test('waits longer after each try, then gives up', async () => {
      const times: number[] = [];
      const fetch = async (): Promise<Response> => {
        times.push(Date.now());
        throw new TypeError('offline');
      };
      const { error } = await read({ lastEventId: positionOf(one), fetch });

      expect(error).toMatchObject({ kind: 'disconnected', cause: new TypeError('offline') });
      const waits = times.slice(1).map((time, at) => time - (times[at] as number));
      expect(waits).toHaveLength(10);
      waits.forEach((wait, at) => {
        const longest = Math.min(10_000, 250 * 2 ** at);
        expect(wait).toBeGreaterThanOrEqual(longest / 2);
        expect(wait).toBeLessThanOrEqual(longest);
      });
    });

    test('starts counting again once the server has said something', async () => {
      const lost = Array.from({ length: 8 }, () => new TypeError('offline'));
      const { fetch } = answering(
        ...lost,
        stream(': open\n\n', ': ping\n\n'),
        ...lost,
        stream(durable(one)),
        ...lost,
        stream(durable(completed)),
      );
      const { names, error } = await read({ lastEventId: 'chat/run-1/start', fetch });
      expect(error).toBeUndefined();
      expect(names).toEqual(['one', completed.name]);
    });

    test('gives up on a server that says it is there, and nothing else', async () => {
      const { fetch, asked } = answering(...Array.from({ length: 20 }, () => stream(': open\n\n')));
      const { error } = await read({ lastEventId: positionOf(one), fetch });
      expect(error).toMatchObject({ kind: 'disconnected' });
      expect(asked).toHaveLength(11);
    });

    test('takes a line without a heartbeat for dead', async () => {
      const silent = openAnswer();
      silent.send(begun, durable(one));
      const { fetch } = answering(silent.response, stream(durable(completed)));
      const from = Date.now();
      expect((await read({ start, fetch })).names).toEqual(['one', completed.name]);
      expect(silent.isClosed()).toBe(true);
      expect(Date.now() - from).toBeGreaterThanOrEqual(45_000);
    });

    test('asks again when no answer begins, and hangs up on the first try', async () => {
      const signals: Array<AbortSignal | null | undefined> = [];
      const fetch = async (_: string, { signal }: RequestInit): Promise<Response> => {
        signals.push(signal);
        return signals.length === 1 ? new Promise(() => {}) : stream(durable(completed));
      };
      const from = Date.now();
      const { names } = await read({ lastEventId: positionOf(one), fetch });
      expect(names).toEqual([completed.name]);
      expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
      expect(Date.now() - from).toBeGreaterThanOrEqual(30_000);
      expect(Date.now() - from).toBeLessThan(31_000);
    });

    test.each([
      ['goes on', { lastEventId: positionOf(one) }],
      ['starts', { start }],
    ])('gives up after about a minute without an answer: one that %s', async (_name, options) => {
      const fetch = vi.fn(() => new Promise<Response>(() => {}));
      const from = Date.now();
      const { error } = await read({ ...options, fetch });
      expect(error).toBeInstanceOf(ChatError);
      expect(error).toMatchObject({ _tag: 'ChatError', name: 'ChatError', kind: 'disconnected' });
      expect(Date.now() - from).toBeLessThan(65_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    test('waits for as long as the server asks for', async () => {
      const busy = Response.json({}, { status: 503, headers: { 'Retry-After': '30' } });
      const { fetch } = answering(busy, stream(durable(completed)));
      const from = Date.now();
      expect((await read({ lastEventId: positionOf(one), fetch })).error).toBeUndefined();
      expect(Date.now() - from).toBeGreaterThanOrEqual(30_000);
    });

    test('a heartbeat keeps the line open', async () => {
      const answer = openAnswer();
      answer.send(begun);
      const beat = setInterval(() => answer.send(': ping\n\n'), 15_000);
      setTimeout(() => {
        clearInterval(beat);
        answer.send(durable(completed));
      }, 100_000);
      const { fetch, asked } = answering(answer.response);
      expect((await read({ start, fetch })).names).toEqual([completed.name]);
      expect(asked).toHaveLength(1);
    });
  });

  describe('when the run waited for its turn in a server that is gone', () => {
    const answers = () => stream(begun, durable(one), durable(completed));

    test('another server does not know it: sends the start event again', async () => {
      const { fetch, asked } = answering(
        lostAfter(waiting, transient(queued)),
        json(404, { error: 'run_not_found' }),
        answers(),
      );
      const { names, error } = await read({ start, fetch });
      expect(error).toBeUndefined();
      expect(names).toEqual([queued.name, 'one', completed.name]);
      expect(asked.map(({ headers }) => headers['last-event-id'])).toEqual([
        undefined,
        'chat/run-1/~start',
        undefined,
      ]);
      expect(asked.map(({ body }) => body)).toEqual([start, undefined, start]);
      const [key] = keysOf(asked);
      expect(keysOf(asked)).toEqual([key, undefined, key]);
    });

    test('the server says that it stops: sends the start event again', async () => {
      const { fetch, asked } = answering(
        stream(waiting, transient(queued), transient(cancelled('shutdown'))),
        json(503, { error: 'network_stopped' }),
        answers(),
      );
      expect((await read({ start, fetch })).names).toEqual([queued.name, 'one', completed.name]);
      expect(asked.map(({ body }) => body)).toEqual([start, start, start]);
    });

    test('ends when somebody has cancelled it', async () => {
      const end = cancelled('requested');
      const { fetch } = answering(stream(waiting, transient(queued), transient(end)));
      expect((await read({ start, fetch })).names).toEqual([queued.name, end.name]);
    });

    test('ends when it had begun', async () => {
      const end = cancelled('shutdown');
      const { fetch } = answering(stream(waiting, durable(one), durable(end)));
      expect((await read({ start, fetch })).names).toEqual(['one', end.name]);
    });

    test('says so when it does not know what started it', async () => {
      const lastEventId = 'chat/run-1/~start';
      const unknown = answering(json(404, { error: 'run_not_found' }));
      const { error } = await read({ lastEventId, fetch: unknown.fetch });
      expect(error).toMatchObject({ kind: 'refused', status: 404 });
      const end = cancelled('shutdown');
      const { fetch } = answering(stream(transient(end)));
      expect((await read({ lastEventId, fetch })).names).toEqual([end.name]);
    });
  });

  describe('when the server refuses', () => {
    test.each([
      ['a login that has expired', 401, { error: 'unauthorized' }, 'unauthorized'],
      ['a run nobody knows', 404, { error: 'run_not_found' }, 'run_not_found'],
      ['a body that is no object', 400, 'no', undefined],
    ])('%s ends it, also in the middle', async (_name, status, body, code) => {
      const refused = { kind: 'refused', status, message: expect.stringContaining(`${status}`) };
      const atOnce = await read({ start, fetch: answering(json(status, body)).fetch });
      expect(atOnce.error).toMatchObject(refused);
      expect((atOnce.error as ChatError).code).toBe(code);

      const { fetch, asked } = answering(stream(begun, durable(one)), json(status, body));
      const later = await read({ start, fetch });
      expect(later.names).toEqual(['one']);
      expect(later.error).toMatchObject(refused);
      expect(asked).toHaveLength(2);
    });

    test('an answer that breaks off is still one', async () => {
      const answer = openAnswer('application/json');
      answer.cut();
      const { fetch } = answering(new Response(answer.response.body, { status: 403 }));
      expect((await read({ start, fetch })).error).toMatchObject({ kind: 'refused', status: 403 });
    });

    test('a server that fails is asked a few times to start, always with the same key', async () => {
      const failing = () => new Response('Internal Server Error', { status: 500 });
      const always = answering(failing(), failing(), failing(), failing());
      const { error } = await read({ start, fetch: always.fetch });
      expect(error).toMatchObject({ kind: 'refused', status: 500 });
      expect(new Set(keysOf(always.asked)).size).toBe(1);
      expect(always.asked).toHaveLength(4);

      // It may have begun the run, and only its answer did not come through.
      const once = answering(failing(), stream(begun, durable(completed)));
      expect(await read({ start, fetch: once.fetch })).toMatchObject({
        names: [completed.name],
        error: undefined,
      });
    });

    test('a page in place of a stream, such as a login, is an error', async () => {
      const page = openAnswer('text/html');
      const { fetch } = answering(page.response);
      expect((await read({ start, fetch })).error).toMatchObject({ kind: 'refused', status: 200 });
      expect(page.isClosed()).toBe(true);
      // Also when its connection is lost at the same time.
      const broken = openAnswer('text/html');
      broken.cut();
      const { error } = await read({ start, ...answering(broken.response) });
      expect(error).toMatchObject({ kind: 'refused', status: 200 });
      const nothing = answering(new Response(null));
      expect((await read({ start, fetch: nothing.fetch })).error).toMatchObject({
        kind: 'refused',
      });
    });
  });

  describe('when the server cannot say how the run goes on', () => {
    test('gives up on it, however often it says that it is there', async () => {
      const answer = () => stream(': here\n\n', transient(cutOff('run-unavailable')));
      const { fetch, asked } = answering(...Array.from({ length: 9 }, () => answer));
      expect((await read({ lastEventId: positionOf(one), fetch })).names).toHaveLength(1);
      expect(asked).toHaveLength(4);
    });

    test.each(['run-unavailable', 'stream-error'])('%s: it asks again', async (kind) => {
      const { fetch, asked } = answering(
        stream(begun, durable(one), transient(cutOff(kind))),
        stream(durable(two), transient(cutOff(kind))),
        stream(durable(completed)),
      );
      expect((await read({ start, fetch })).names).toEqual(['one', 'two', completed.name]);
      expect(asked[2]?.headers['last-event-id']).toBe(positionOf(two));
    });

    test('says so as the end of the run, when it never can', async () => {
      const answers = Array.from({ length: 4 }, () => stream(transient(cutOff('run-unavailable'))));
      const { events } = await read({ lastEventId: positionOf(one), ...answering(...answers) });
      expect(events).toEqual([{ ...cutOff('run-unavailable'), lastEventId: positionOf(one) }]);
    });

    test('says so at once, when it does not even know the run', async () => {
      const { fetch } = answering(stream(transient(cutOff('stream-error'))));
      expect((await read({ start, fetch })).names).toEqual(['m4trix:run.failed']);
    });
  });

  test('of the runs begun in it, gives each event once, and does not end with them', async () => {
    const child = { runId: 'child', parentRunId: 'run-1' };
    const step = event('step', {}, { ...child, eventId: 'c1' });
    const childEnd = event(completed.name, {}, { ...child, eventId: 'c2' });
    const delta = event('delta', {}, { ...child, eventId: undefined });
    const { fetch } = answering(
      stream(begun, transient(step), transient(delta)),
      stream(transient(step), transient(delta), transient(childEnd), durable(completed)),
    );
    const { events } = await read({ start, fetch });
    expect(events.map(({ name, meta }) => [meta.runId, name])).toEqual([
      ['child', 'step'],
      ['child', 'delta'],
      ['child', 'delta'],
      ['child', completed.name],
      ['run-1', completed.name],
    ]);
  });

  describe('signal', () => {
    test('ends it without an error while events come', async () => {
      const answer = openAnswer();
      answer.send(begun, durable(one) + durable(two));
      const { fetch, asked } = answering(answer.response);
      const page = new AbortController();
      const names: string[] = [];
      for await (const { name } of followRun(url, { start, fetch, signal: page.signal })) {
        names.push(name);
        page.abort();
      }
      expect(names).toEqual(['one']);
      expect(asked).toHaveLength(1);
      expect(answer.isClosed()).toBe(true);
    });

    test('ends it while it waits for the next event', async () => {
      const answer = openAnswer();
      answer.send(begun, durable(one));
      const page = new AbortController();
      const events = followRun(url, {
        start,
        fetch: answering(answer.response).fetch,
        signal: page.signal,
      });
      await events.next();
      const next = events.next();
      page.abort();
      expect(await next).toEqual({ done: true, value: undefined });
      expect(answer.isClosed()).toBe(true);
    });

    test('ends it while it waits for an answer, or for the next try', async () => {
      const page = new AbortController();
      let line: AbortSignal | null | undefined;
      const waiting = async (_: string, { signal }: RequestInit): Promise<Response> => {
        line = signal;
        page.abort();
        return new Promise(() => {});
      };
      expect(await read({ start, fetch: waiting, signal: page.signal })).toMatchObject({
        names: [],
        error: undefined,
      });
      expect(line?.aborted).toBe(true);

      const other = new AbortController();
      const { fetch, asked } = answering(new TypeError('offline'));
      const events = followRun(url, { lastEventId: 'a/b/c', fetch, signal: other.signal });
      const next = events.next();
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      other.abort();
      expect(await next).toEqual({ done: true, value: undefined });
      expect(asked).toHaveLength(1);
    });

    test('asks nobody when it is aborted before', async () => {
      const { fetch, asked } = answering(new TypeError('offline'));
      const signal = AbortSignal.abort();
      expect((await read({ lastEventId: 'a/b/c', fetch, signal })).error).toBeUndefined();
      expect(asked).toEqual([]);
    });
  });

  test('hangs up when the page stops reading', async () => {
    const answer = openAnswer();
    answer.send(begun, durable(one));
    for await (const _ of followRun(url, { start, fetch: answering(answer.response).fetch })) break;
    expect(answer.isClosed()).toBe(true);
  });

  test('asks for the headers before each request', async () => {
    let token = 0;
    const headers = async () => ({ Authorization: `Bearer ${++token}` });
    const { fetch, asked } = answering(stream(begun), stream(durable(completed)));
    await read({ start, fetch, headers });
    expect(asked.map((it) => it.headers.authorization)).toEqual(['Bearer 1', 'Bearer 2']);

    const fixed = answering(stream(durable(completed)));
    await read({ start, fetch: fixed.fetch, headers: { 'X-Client': 'page' } });
    expect(fixed.asked[0]?.headers).toMatchObject({ 'x-client': 'page' });
  });

  test('asks for a stream, whatever the page says it accepts', async () => {
    // With this alone the server would begin the run and answer without its events.
    const headers = { Accept: 'application/json', 'X-Tab': '1' };
    const { fetch, asked } = answering(lostAfter(begun), stream(durable(completed)));
    await read({ start, headers, fetch });
    const sent = { accept: 'text/event-stream', 'x-tab': '1' };
    expect(asked).toMatchObject([{ headers: sent }, { headers: sent }]);
  });

  test('uses the global fetch without another', async () => {
    const { fetch, asked } = answering(stream(durable(completed)));
    vi.stubGlobal('fetch', fetch);
    try {
      expect((await read({})).names).toEqual([completed.name]);
      expect(asked[0]?.body).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
