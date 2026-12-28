import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import {
  Build,
  Built,
  build,
  createDoors,
  createWorkshop,
  Order,
} from '../agent-network/detached-runs.spec-helper.js';
import type { Envelope } from '../agent-network/envelope.js';
import { sseEventId } from '../agent-network/event-position.js';
import { type ChildEndedPayload, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import { createTalk } from '../agent-network/when-busy.spec-helper.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import type { ClientFailure } from './client-errors.js';
import { openPage, type Page } from './page.spec-helper.js';
import { registerSSEStream, type SseProxyConsumerOptions } from './proxy-consumer.js';

/** Detached runs, for clients over HTTP. */

const contextId = 'c';
const { childStarted, childEnded, completed } = RunLifecycleEvent;

const cleanUps: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

const post = (job: string, runId: string): Request =>
  new Request(`http://test/api?chat=${contextId}&run=${runId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ job }),
  });
const paramOf = (request: Request, name: string): string =>
  new URL(request.url).searchParams.get(name) ?? '';
const ids = {
  requestToContextId: (request: Request) => paramOf(request, 'chat'),
  requestToRunId: (request: Request) => paramOf(request, 'run'),
};

async function open(options: SseProxyConsumerOptions = {}) {
  const shop = await createWorkshop();
  const { app } = shop;
  const consumer = registerSSEStream({ triggerEvents: [Order], ...options });
  const endpoint = FetchEndpoint.from(app.expose(consumer), ids);
  const pages: Page[] = [];
  const read = (handler: Parameters<typeof openPage>[0], request: Request): Page => {
    const page = openPage(handler, request);
    pages.push(page);
    return page;
  };
  cleanUps.push(async () => {
    for (const page of pages) page.leave();
    await app.stop();
    await shop.expectAllOver();
  });
  return {
    ...shop,
    send: (job: string, runId = `r-${job}`) => read(endpoint.handler(), post(job, runId)),
    follow: (chat = contextId) =>
      read(endpoint.conversationHandler(), new Request(`http://test/events?chat=${chat}`)),
    comeBack: (position: string) =>
      read(
        endpoint.handler(),
        new Request('http://test/api', {
          method: 'POST',
          headers: { 'last-event-id': position },
        }),
      ),
    cancel: (runId: string) =>
      endpoint.cancelHandler()(new Request(`http://test/api?runId=${runId}`, { method: 'DELETE' })),
  };
}

const about = (page: Page, name: string): ChildEndedPayload | undefined =>
  page.events().find((event) => event.name === name)?.payload as ChildEndedPayload | undefined;
const reportIn = (page: Page) => vi.waitFor(() => expect(page.names()).toContain('rang'));

describe('app.expose', () => {
  test('the stream of the run it was begun in ends without it, and says that it goes on', async () => {
    const shop = await open({ children: true });
    const page = shop.send('a');
    await page.done;
    expect([...page.names()].sort()).toEqual(['order', childStarted, 'ordered', completed].sort());
    const { runId } = await shop.buildOf('a');
    expect(about(page, childStarted)).toMatchObject({ runId, detached: true });
    expect(shop.network.getRunRegistry().has(runId)).toBe(true);
  });

  test.each([
    { children: false, inIt: [] },
    { children: true, inIt: ['build', 'built', completed] },
  ])('the stream of the conversation has it with children: $children', async (how) => {
    const shop = await open({ children: how.children });
    const page = shop.follow();
    await vi.waitFor(() => expect(page.status()).toBe(200));
    await shop.send('a').done;
    shop.doors.open('a');
    await reportIn(page);
    await vi.waitFor(() => expect(page.names().at(-1)).toBe(completed));

    const { runId, contextId: own } = await shop.buildOf('a');
    const isOfIt = ({ meta }: Envelope): boolean => meta.runId === runId;
    expect(
      page
        .events()
        .filter(isOfIt)
        .map(({ name }) => name),
    ).toEqual(how.inIt);
    // The conversation it has is told to who gets its events, and to nobody else.
    for (const name of [childStarted, childEnded]) {
      expect(about(page, name)).toMatchObject({ runId, detached: true });
      expect(about(page, name)?.contextId).toBe(how.children ? own : undefined);
    }
    // A client comes back to an event of the conversation, whatever it has got since.
    const positions = page.frames.flatMap(({ id }) => id ?? []);
    const isInConversation = (id: string): boolean => id.startsWith(`${contextId}/`);
    expect(positions.filter((id) => !isInConversation(id))).toEqual([]);
    const inIt = sseEventId({ contextId: own, runId, eventId: 'e1' });
    expect(isInConversation(inIt as string)).toBe(false);
  });

  test('a stream without a run of its own has it with children: true, and not without', async () => {
    for (const children of [false, true]) {
      const shop = await createWorkshop();
      const seen: Envelope[] = [];
      const leave = new AbortController();
      const api = shop.app.expose(registerSSEStream({ children }));
      const request = new Request('http://test/api', { signal: leave.signal });
      const reading = api.createStream({ request }, async (stream) => {
        for await (const event of stream) seen.push(event);
      });
      const names = () => seen.map(({ name }) => name);
      cleanUps.push(async () => {
        leave.abort();
        await reading;
        await shop.app.stop();
      });
      const isFollowed = () => vi.waitFor(() => expect(names()).toContain('ordered'));
      // It says nothing when it is there, so the first order may come before it.
      await vi.waitFor(async () => {
        await shop.app.start(Order.make({ job: 'early' }), { contextId });
        expect(names()).toContain('ordered');
      });
      await isFollowed();
      shop.doors.open('early');
      seen.length = 0;
      await shop.app.start(Order.make({ job: 'a' }), { contextId: 'other' });
      const { runId } = await shop.buildOf('a');
      shop.doors.open('a');
      await vi.waitFor(() =>
        expect(seen.map(({ payload }) => (payload as { text?: string }).text)).toContain(
          'completed a',
        ),
      );
      const ofIt = seen.filter(({ meta }) => meta.runId === runId).map(({ name }) => name);
      expect(ofIt).toEqual(children ? ['build', 'built', completed] : []);
    }
  });

  test('a client cannot follow it, come back to it or go on with its conversation', async () => {
    const shop = await open({ children: true });
    await shop.send('a').done;
    const { contextId: own, runId } = await shop.buildOf('a');
    const ofIt = () => shop.stored.filter(({ meta }) => meta.runId === runId);
    await vi.waitFor(() => expect(ofIt().length).toBeGreaterThan(0));

    const following = shop.follow(own);
    await following.done;
    expect(following.status()).toBe(404);
    const comeBack = async (): Promise<void> => {
      for (const { meta } of ofIt()) {
        const page = shop.comeBack(sseEventId(meta) as string);
        await page.done;
        expect(page.status(), meta.eventId).toBe(404);
      }
    };
    // While it goes on, and when it is over.
    await comeBack();
    shop.doors.open('a');
    await vi.waitFor(() => expect(shop.log()).toContain('rang completed a'));
    await comeBack();
  });

  test('a client that knows its id stops it like any run of its user, and is told of its end', async () => {
    const shop = await open();
    const page = shop.follow();
    await vi.waitFor(() => expect(page.status()).toBe(200));
    await shop.send('a').done;
    const { runId } = about(page, childStarted) ?? {};
    expect((await shop.cancel(runId as string)).ok).toBe(true);
    await reportIn(page);
    expect(about(page, childEnded)).toMatchObject({ runId, status: 'cancelled' });
  });
});

describe('network.expose', () => {
  test('has no place for it: start rejects, and says what to do', async () => {
    const doors = createDoors();
    const asked: string[] = [];
    const clerk = Agent.of('clerk')
      .listensTo([Order])
      .emits([Build])
      .logic(async ({ triggerEvent, start }) => {
        asked.push(triggerEvent.payload.job);
        await start(build('a'), { until: Built, detached: true });
      });
    const builder = Agent.of('builder')
      .listensTo([Build])
      .emits([Built])
      .logic(async () => doors.pass('a'));
    const talk = createTalk({ hasSpeaker: false, agents: [clerk, builder] });
    const failures: ClientFailure[] = [];
    const errorMessage = (failure: ClientFailure): string => {
      failures.push(failure);
      return 'No.';
    };
    const consumer = registerSSEStream({ triggerEvents: [Order], errorMessage });
    const endpoint = FetchEndpoint.from(talk.network.expose(consumer), ids);
    const page = openPage(endpoint.handler(), post('a', 'r1'));
    await page.done;

    expect(asked).toEqual(['a']);
    expect(page.names()).toEqual(['order', RunLifecycleEvent.failed]);
    const [{ message, agentId } = {}] = failures;
    expect(agentId).toBe('clerk');
    expect(message).toMatch(/^ctx\.start: a detached run goes on after the request/);
    expect(message).toContain('const app = await network.start()');
    expect(message).toContain('app.expose(...) in place of network.expose(...)');
    // Nothing of it has begun.
    expect(doors.reached).toEqual([]);
    expect(talk.runsStored()).toEqual(['r1']);
    await talk.expectNothingLeft();
  });
});
