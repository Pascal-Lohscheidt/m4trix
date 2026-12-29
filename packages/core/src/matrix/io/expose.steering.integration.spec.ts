import { afterEach, describe, expect, test, vi } from 'vitest';
import { storeKeyOf } from '../agent-network/history.js';
import { createTalk, Said, say } from '../agent-network/when-busy.spec-helper.js';
import type { Page } from './page.spec-helper.js';
import type { SseProxyConsumerOptions } from './proxy-consumer.js';
import { cleanUp, worlds, worldsAndProcesses } from './worlds.spec-helper.js';

/**
 * Events that steer the run that goes on in their conversation, over HTTP. With `network.expose` that
 * run is on the plane of another request, and with two processes in the one that does not get it.
 */

afterEach(cleanUp);

const queued = 'm4trix:run.queued';
const completed = 'm4trix:run.completed';
const own = ['say', 'said', completed];

/** The events of a page, each with the run it is of: `r1 say 2`. */
const story = (page: Page): string[] =>
  page.events().map(({ name, meta, payload }) => {
    const { text } = payload as { text?: string };
    return [meta.runId, name.replace(/^m4trix:run\./, ''), text].filter(Boolean).join(' ');
  });

describe.each(worldsAndProcesses)('%s: a request that steers', (_name, open, options) => {
  const withFirst = async (consumer: SseProxyConsumerOptions = {}) => {
    const talk = createTalk(options);
    const world = await open(talk, { whenBusy: 'steer', ...consumer });
    const first = world.send('1', { runId: 'r1' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
    /** The texts that wait for their turn where the first run goes on. */
    const waiting = () =>
      talk.network
        .getRunPlaces()
        .waitingIn(storeKeyOf({ contextId: 'c' }))
        .map(({ payload }) => (payload as { text: string }).text);
    /** A request with an event that waits. */
    const steer = async (text: string, how: Parameters<typeof world.send>[1] = {}) => {
      const page = world.send(text, { runId: `r${text}`, ...how });
      await vi.waitFor(() => expect(page.names()).toEqual([queued]));
      await vi.waitFor(() => expect(waiting()).toContain(text));
      return page;
    };
    return { ...talk, ...world, first, steer };
  };

  test('says that its event waits, then has that, and what follows in the run that has it', async () => {
    const talk = await withFirst();
    const second = await talk.steer('2');
    expect(second.status()).toBe(200);
    expect(second.frames[0]).toEqual({ id: expect.stringMatching(/^c\/r2\/~/) });
    const eventId = second.frames[0]?.id?.split('~')[1];
    expect(second.events()[0]).toMatchObject({
      payload: { position: 1 },
      meta: { runId: 'r2', contextId: 'c', causationId: eventId },
    });
    expect(talk.stored).toHaveLength(1);

    talk.release('1');
    await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
    talk.release('2');
    await Promise.all([second.done, talk.first.done]);
    expect(story(second)).toEqual(['r2 queued', 'r1 say 2', 'r1 said 2', 'r1 completed']);
    expect(story(talk.first)).toEqual([
      ...['r1 say 1', 'r1 said 1'],
      ...['r1 say 2', 'r1 said 2', 'r1 completed'],
    ]);
    // Positions are those of the run that it follows.
    const ids = second.frames.flatMap(({ id, data }) => (data ? [id] : []));
    expect(ids).toEqual([second.frames[0]?.id, ...ids.slice(1).map(() => expect.any(String))]);
    expect(ids[1]).toBe(`c/r1/${eventId}`);
    expect(talk.runsStored()).toEqual(['r1']);
    expect(talk.traced.begun).toEqual(['r1']);
    await talk.expectNothingLeft();
  });

  test('begins a run with the id it has chosen when the one that goes on ends first', async () => {
    const talk = await withFirst();
    // Nobody in the run has time for it any more: it is cancelled.
    const second = await talk.steer('2');
    expect((await talk.stop('r1')).status).toBe(200);
    talk.releaseAll();
    await second.done;
    expect(story(second)).toEqual(['r2 queued', 'r2 say 2', 'r2 said 2', 'r2 completed']);
    expect(talk.runsStored()).toEqual(['r1', 'r2']);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });

  test('begins one at once where nothing goes on', async () => {
    const talk = createTalk(options);
    talk.releaseAll();
    const world = await open(talk, { whenBusy: 'steer' });
    const page = world.send('1', { runId: 'r1' });
    await page.done;
    expect(page.names()).toEqual(own);
  });

  test('sent again it gets the run that has its event, from that on', async () => {
    const talk = await withFirst();
    const second = await talk.steer('2', { key: 'k' });
    const again = talk.send('2', { runId: 'r2', key: 'k' });
    await vi.waitFor(() => expect(again.names()).toEqual([queued]));
    talk.release('1');
    await vi.waitFor(() => expect(second.names()).toEqual([queued, 'say']));
    const late = talk.send('2', { runId: 'r2', key: 'k' });
    await vi.waitFor(() => expect(story(late)).toEqual(['r1 say 2']));
    talk.release('2');
    await Promise.all([second, again, late, talk.first].map((page) => page.done));
    const over = talk.send('2', { runId: 'r2', key: 'k' });
    await over.done;

    const fromIt = ['r1 say 2', 'r1 said 2', 'r1 completed'];
    for (const page of [second, again]) expect(story(page)).toEqual(['r2 queued', ...fromIt]);
    for (const page of [late, over]) expect(story(page)).toEqual(fromIt);
    const positions = (page: Page) => page.frames.slice(-3).map(({ id }) => id);
    for (const page of [again, late, over]) expect(positions(page)).toEqual(positions(second));
    // Without the key it is another request with the same id.
    const stranger = talk.send('2', { runId: 'r2' });
    expect(await stranger.done).toEqual({ error: 'run_id_in_use' });
    expect(talk.heard).toEqual(['1', '2']);
    await talk.expectNothingLeft();
  });

  test('ten at once are all read, in their order, each on its stream', async () => {
    const talk = await withFirst();
    const pages: Page[] = [];
    for (let i = 2; i <= 10; i++) pages.push(await talk.steer(`${i}`));
    talk.releaseAll();
    await Promise.all(pages.map(({ done }) => done));
    expect(talk.heard).toEqual(Array.from({ length: 10 }, (_, i) => `${i + 1}`));
    expect(talk.runsStored()).toEqual(['r1']);
    pages.forEach((page, at) => {
      const seen = story(page).filter((line) => !line.endsWith('queued'));
      expect(seen[0]).toBe(`r1 say ${at + 2}`);
      expect(seen.at(-1)).toBe('r1 completed');
    });
    await talk.expectNothingLeft();
  });

  describe('with two events', () => {
    const both: SseProxyConsumerOptions = {
      triggerEvents: undefined,
      onRequest: ({ emitStartEvent, payload }) => {
        const { text } = payload as { text: string };
        emitStartEvent({ event: say(text) });
        if (text === '2') emitStartEvent({ runId: 'r3', event: say('3') });
      },
    };

    test('has them read by the run that goes on, in their order', async () => {
      const talk = await withFirst(both);
      await talk.steer('2');
      talk.release('1');
      await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
      talk.releaseAll();
      await talk.first.done;
      expect(talk.heard).toEqual(['1', '2', '3']);
      expect(talk.runsStored()).toEqual(['r1']);
      await talk.expectNothingLeft();
    });

    test('begins their runs in one turn when that run ends first', async () => {
      const talk = await withFirst(both);
      await talk.steer('2');
      await talk.stop('r1');
      await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2', '3']));
      talk.releaseAll();
      await talk.expectNothingLeft();
      const read = talk.stored.filter(({ name }) => name === 'say');
      expect(read.map(({ payload }) => payload)).toEqual(['1', '2', '3'].map((text) => ({ text })));
    });
  });

  test('that is stopped while it waits is nothing any more', async () => {
    const talk = await withFirst();
    const second = await talk.steer('2');
    expect((await talk.stop('r2')).status).toBe(200);
    await second.done;
    expect(second.events().at(-1)).toMatchObject({ payload: { reason: 'requested' } });
    talk.releaseAll();
    await talk.first.done;
    expect(talk.heard).toEqual(['1']);
    await talk.expectNothingLeft();
  });

  test('that leaves takes nothing back, and does not stop the run that has it', async () => {
    const talk = await withFirst({ reconnectWindow: 0 });
    const waiting = await talk.steer('2');
    waiting.leave();
    const third = await talk.steer('3');
    talk.release('1');
    talk.release('2');
    await vi.waitFor(() => expect(third.names().at(-1)).toBe('say'));
    third.leave();
    talk.release('3');
    await talk.first.done;
    expect(story(talk.first)).toEqual([
      ...['r1 say 1', 'r1 said 1'],
      ...['r1 say 2', 'r1 said 2'],
      ...['r1 say 3', 'r1 said 3', 'r1 completed'],
    ]);
    await talk.expectNothingLeft();
    await talk.expectNoReaders();
  });

  test('is a reader of the run that has it', async () => {
    const talk = await withFirst({ reconnectWindow: '300 millis' });
    const second = await talk.steer('2');
    talk.release('1');
    await vi.waitFor(() => expect(second.names()).toEqual([queued, 'say']));
    // The one that began it is gone, but not everybody.
    talk.first.leave();
    await new Promise((resolve) => setTimeout(resolve, 500));
    talk.release('2');
    await second.done;
    expect(story(second).at(-1)).toBe('r1 completed');
    await talk.expectNothingLeft();
  });

  test('is not taken twice: the id it had is in use', async () => {
    const talk = await withFirst();
    const second = await talk.steer('2');
    talk.release('1');
    await vi.waitFor(() => expect(second.names()).toEqual([queued, 'say']));
    const again = talk.send('2', { runId: 'r2' });
    expect(await again.done).toEqual({ error: 'run_id_in_use' });
    expect(again.status()).toBe(409);
    // It is no run, so there is none to stop.
    expect((await talk.stop('r2')).status).toBe(404);
  });

  test('has only what its options let through', async () => {
    const talk = await withFirst({ events: [Said] });
    const second = await talk.steer('2');
    talk.releaseAll();
    await second.done;
    expect(second.names()).toEqual([queued, 'said', completed]);
  });

  test('steers no run of somebody else', async () => {
    const talk = await withFirst();
    const other = talk.send('2', { runId: 'r2', user: 'eve' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
    talk.releaseAll();
    await Promise.all([other.done, talk.first.done]);
    expect(story(other)).toEqual(['r2 say 2', 'r2 said 2', 'r2 completed']);
  });

  describe('when its client comes back', () => {
    const withLost = async () => {
      const talk = await withFirst();
      const second = await talk.steer('2');
      second.leave();
      return { ...talk, position: second.lastEventId() };
    };

    test('while it waits: it sees that, and then all of it', async () => {
      const talk = await withLost();
      const back = talk.comeBack(talk.position);
      await vi.waitFor(() => expect(back.positions()).toEqual([1]));
      expect(back.frames[0]?.id).toBe(talk.position);
      talk.releaseAll();
      await back.done;
      expect(story(back)).toEqual(['r2 queued', 'r1 say 2', 'r1 said 2', 'r1 completed']);
    });

    test('once a run has it: with the event, which it did not get', async () => {
      const talk = await withLost();
      talk.release('1');
      await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
      await vi.waitFor(() => expect(talk.has('r2')).toBe(false));
      const back = talk.comeBack(talk.position);
      await vi.waitFor(() => expect(story(back)).toEqual(['r1 say 2']));
      expect(await talk.comeBack(talk.position, 'eve').done).toEqual({ error: 'run_not_found' });
      talk.release('2');
      await back.done;
      expect(story(back)).toEqual(['r1 say 2', 'r1 said 2', 'r1 completed']);
      // And from where it is then, like any client of that run.
      const later = talk.comeBack(back.frames[0]?.id as string);
      await later.done;
      expect(story(later)).toEqual(['r1 said 2', 'r1 completed']);
      // Also when that is over.
      await talk.expectNothingLeft();
      const late = talk.comeBack(talk.position);
      await late.done;
      expect(story(late)).toEqual(['r1 say 2', 'r1 said 2', 'r1 completed']);
    });

    test('in the moment a run takes it, however that falls: everything once, in order', {
      timeout: 30_000,
    }, async () => {
      // Another process looks at it every now and then only.
      for (let i = 0; i < 30; i += options.isShared ? 6 : 1) {
        const talk = await withLost();
        talk.releaseAll();
        for (let tick = 0; tick < i; tick++) await Promise.resolve();
        const back = talk.comeBack(talk.position);
        await back.done;
        const seen = story(back);
        expect(seen[0] === 'r2 queued' ? seen.slice(1) : seen, `after ${i} ticks`).toEqual([
          ...['r1 say 2', 'r1 said 2', 'r1 completed'],
        ]);
      }
    });
  });
});

describe('app.expose', () => {
  const [[, open]] = worlds as [(typeof worlds)[number]];

  test('an event that a handle publishes steers as well', async () => {
    const talk = createTalk();
    const { api, send } = await open(talk, { whenBusy: 'steer' });
    const first = send('1', { runId: 'r1' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
    let isTaken: boolean | undefined;
    const publishing = api
      .publish(say('2'), { meta: { runId: 'r2', contextId: 'c' } })
      .then((result) => {
        isTaken = result;
      });
    const key = storeKeyOf({ contextId: 'c' });
    await vi.waitFor(() => {
      expect(talk.network.getRunPlaces().waitingIn(key)).toHaveLength(1);
    });
    expect(isTaken).toBeUndefined();
    talk.releaseAll();
    await publishing;
    expect(isTaken).toBe(true);
    await first.done;
    expect(talk.runsStored()).toEqual(['r1']);
    expect(talk.heard).toEqual(['1', '2']);
    await talk.expectNothingLeft();
  });

  test('a request that wants no stream is told where its event waits', async () => {
    const talk = createTalk();
    const { api, send } = await open(talk, { whenBusy: 'steer', reconnectWindow: '1 minute' });
    const first = send('1', { runId: 'r1' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
    const request = new Request('http://test/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '2' }),
    });
    const accepted = await api.startRun?.({ request, runId: 'r2', contextId: 'c' });
    expect(accepted).toEqual({
      runId: 'r2',
      contextId: 'c',
      lastEventId: expect.stringMatching(/^c\/r2\/~/),
    });
    const waiting = talk.network.getRunPlaces().waitingIn(storeKeyOf({ contextId: 'c' }));
    expect(waiting.map(({ payload }) => payload)).toEqual([{ text: '2' }]);
    /** What the conversation has from there on, however long its reader was away. */
    const follow = (lastEventId: string) => {
      const names: string[] = [];
      const done = api.createConversationStream?.(
        { request: new Request('http://test/api'), contextId: 'c', lastEventId },
        async (stream) => {
          for await (const { name, meta } of stream) {
            names.push(`${meta.runId} ${name}`);
            if (name === completed) return;
          }
        },
      );
      return { names, done };
    };
    const before = follow(accepted?.lastEventId as string);
    await vi.waitFor(() => expect(before.names).toEqual(['r2 m4trix:run.queued']));
    talk.release('1');
    await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
    const after = follow(accepted?.lastEventId as string);
    talk.release('2');
    await Promise.all([first.done, before.done, after.done]);
    expect(before.names).toEqual([
      ...['r2 m4trix:run.queued', 'r1 said'],
      ...['r1 say', 'r1 said', `r1 ${completed}`],
    ]);
    expect(after.names).toEqual(['r1 say', 'r1 said', `r1 ${completed}`]);
    await talk.expectNothingLeft();
  });
});
