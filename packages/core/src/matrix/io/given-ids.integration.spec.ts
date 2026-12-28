import { Schema as S } from 'effect';
import { describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { newChildContext } from '../agent-network/child-context.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { chatEndpoint } from '../chat/chat-endpoint.js';
import { ContextFold } from '../context/context-fold.js';
import { InvalidEventError } from '../validation.js';
import { FetchEndpoint, type FetchEndpointOptions } from './adapters/fetch-endpoint.js';
import {
  type ProxyExposeContext,
  registerCustomProxy,
  registerSSEStream,
} from './proxy-consumer.js';

/** Ids that a client gives a run or a conversation go into the index of a store. */

const Asked = AgentNetworkEvent.of('asked', S.Struct({}));
const Answered = AgentNetworkEvent.of('answered', S.Struct({ in: S.String }));
const Passed = AgentNetworkEvent.of('passed', S.Struct({}));

const LONGEST = 'x'.repeat(255);
const TOO_LONG = 'x'.repeat(256);
const message = 'must be a string of 1 to 255 characters';
const notText = 'must be well-formed Unicode without NUL characters';

/** What is no id, and what is said of it. */
const noIds = [
  ['that is too long', TOO_LONG, message],
  ['that is empty', '', message],
  ['with a NUL character', 'a\0b', notText],
  ['with half a surrogate pair', 'a\ud83db', notText],
] as const;

/** `asked` is answered with the conversation it is in; `passed` is asked on in the same one. */
function answeringNetwork() {
  const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(
      Agent.of('answerer')
        .listensTo([Asked])
        .emits([Answered])
        .logic(async ({ emit, triggerEvent }) => {
          emit(Answered.make({ in: triggerEvent.meta.contextId }));
        }),
    )
      .subscribe(mainChannel)
      .publishTo(client);
    registerAgent(
      Agent.of('passer')
        .listensTo([Passed])
        .emits([Asked, Answered])
        .logic(async ({ emit, run, triggerEvent: { meta } }) => {
          emit(
            Answered.make(
              await run(Asked.make({}), { until: Answered, contextId: meta.contextId }),
            ),
          );
        }),
    )
      .subscribe(mainChannel)
      .publishTo(client);
  });
  return { network, store: network.getStore() };
}

const storedIn = async (store: AgentNetworkStore, contextId: string): Promise<number> =>
  (await store.readContext({ namespace: 'anonymous', contextId }, {})).events.length;

const ask = (): Request =>
  new Request('http://test/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });

describe.each(['network.expose', 'app.expose'])('a request to %s', (how) => {
  const answerTo = async (options: FetchEndpointOptions) => {
    const { network, store } = answeringNetwork();
    const app = how === 'app.expose' ? await network.start() : undefined;
    const api = (app ?? network).expose(registerSSEStream({ triggerEvents: [Asked] }));
    const response = await FetchEndpoint.from(api, options).handler()(ask());
    const body = await response.text();
    await app?.stop();
    return { status: response.status, body, store };
  };

  describe.each([
    ['contextId', 'requestToContextId'],
    ['runId', 'requestToRunId'],
  ] as const)('with a %s from %s', (path, option) => {
    test.each(noIds)('%s begins nothing', async (_, id, message) => {
      const { status, body, store } = await answerTo({
        requestToContextId: () => 'chat',
        [option]: () => id,
      });

      expect(status).toBe(400);
      expect(JSON.parse(body)).toEqual({ error: 'invalid_request', issues: [{ path, message }] });
      expect(await storedIn(store, 'chat')).toBe(0);
      expect(await storedIn(store, id)).toBe(0);
    });
  });

  test('is told of both ids at once', async () => {
    const { body } = await answerTo({
      requestToContextId: () => TOO_LONG,
      requestToRunId: () => TOO_LONG,
    });

    expect(JSON.parse(body).issues).toEqual([
      { path: 'runId', message },
      { path: 'contextId', message },
    ]);
  });

  test('may have ids of 255 characters', async () => {
    const { status, body } = await answerTo({
      requestToContextId: () => LONGEST,
      requestToRunId: () => LONGEST,
    });

    expect(status).toBe(200);
    expect(body).toContain(`"payload":{"in":"${LONGEST}"}`);
  });
});

test('ids that an onRequest passes on are looked at, too', async () => {
  const { network, store } = answeringNetwork();
  const api = network.expose(
    registerSSEStream({
      onRequest: ({ emitStartEvent }) =>
        emitStartEvent({ event: Asked.make({}), contextId: TOO_LONG }),
    }),
  );
  const response = await FetchEndpoint.from(api).handler()(ask());

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ issues: [{ path: 'contextId', message }] });
  expect(await storedIn(store, TOO_LONG)).toBe(0);
});

test('an event over the wire of a custom proxy begins no run with such ids', async () => {
  const { network } = answeringNetwork();
  const app = await network.start();
  let wire!: ProxyExposeContext<never, object>;
  const api = app.expose(
    registerCustomProxy({
      kind: 'sse',
      options: {},
      expose: (context) => {
        wire = context;
        return context.createInteractiveStream({});
      },
    }),
  );
  const send = (meta: { runId?: string; contextId?: string }) =>
    wire.publishInbound({ name: 'asked', meta, payload: {} } as never);

  const refused = await send({ runId: 'r', contextId: TOO_LONG }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(InvalidEventError);
  expect(refused).toMatchObject({ issues: [{ path: 'meta.contextId', message }] });
  await expect(send({ runId: '' })).rejects.toBeInstanceOf(InvalidEventError);
  expect(await send({ runId: LONGEST, contextId: LONGEST })).toBe(true);

  // The same from code of the app is a mistake in that.
  await expect(api.publish(Asked.make({}), { meta: { contextId: TOO_LONG } })).rejects.toThrow(
    `proxy.publish: contextId ${message}`,
  );
  await app.stop();
});

test.each(['GET', 'POST', 'DELETE'])('%s of a chat endpoint has no such chat', async (method) => {
  const { network } = answeringNetwork();
  const app = await network.start();
  const endpoint = chatEndpoint(app);
  const request = new Request(`http://test/api/chat?chat=${TOO_LONG}`, { method });
  const response = await endpoint[method as 'GET'](request);

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ issues: [{ path: 'chat' }] });
  await app.stop();
});

describe('app.start and app.run', () => {
  describe.each(['contextId', 'runId'])('refuse a %s', (key) => {
    test.each(noIds)('%s', async (_, id, message) => {
      const { network, store } = answeringNetwork();
      const app = await network.start();

      await expect(app.start(Asked.make({}), { [key]: id })).rejects.toThrow(
        `app.start: ${key} ${message}`,
      );
      await expect(app.run(Asked.make({}), { until: Answered, [key]: id })).rejects.toThrow(
        `app.run: ${key} ${message}`,
      );
      expect(await storedIn(store, id)).toBe(0);
      await app.stop();
    });
  });

  test('may go on with the conversation of a child run, whose id is longer', async () => {
    const { network } = answeringNetwork();
    const app = await network.start();
    const contextId = newChildContext(LONGEST, 'c'.repeat(200));
    expect(contextId.length).toBeGreaterThan(255);

    expect(await app.run(Asked.make({}), { until: Answered, contextId })).toEqual({
      in: contextId,
    });
    // As its agents may.
    expect(await app.run(Passed.make({}), { until: Answered, contextId })).toEqual({
      in: contextId,
    });
    await app.stop();
  });
});

describe('app.events, app.history and app.fold', () => {
  const HowOften = ContextFold.of('howOften')
    .initial(() => 0)
    .on(Asked, (count) => count + 1);

  test.each([
    ['none', undefined, 'must be a non-empty string'],
    ['an empty one', '', 'must be a non-empty string'],
    ['one that is no string', 1, 'must be a non-empty string'],
    ['one with a NUL character', 'a\0b', notText],
    ['one with half a surrogate pair', 'a\ud83db', notText],
  ])('refuse %s for the contextId', async (_, contextId, problem) => {
    const { network } = answeringNetwork();
    const app = await network.start();
    const scope = { contextId } as { contextId: string };

    expect(() => app.events(scope)).toThrow(`app.events: contextId ${problem}`);
    expect(() => app.history(scope)).toThrow(`app.history: contextId ${problem}`);
    await expect(app.fold(HowOften, scope)).rejects.toThrow(`app.fold: contextId ${problem}`);
    await app.stop();
  });

  test('read a conversation of any id, such as one from before there was a limit', async () => {
    const { network, store } = answeringNetwork();
    const app = await network.start();
    const meta = { runId: 'r', contextId: TOO_LONG, eventId: 'e' };
    await store.append(
      { namespace: 'anonymous', contextId: TOO_LONG },
      { name: 'asked', meta, payload: {} },
    );

    expect((await app.history(meta).context()).events).toHaveLength(1);
    expect(await app.fold(HowOften, meta)).toBe(1);
    for await (const event of app.events(meta, { after: { contextId: TOO_LONG } })) {
      expect(event).toMatchObject({ name: 'asked', meta });
      break;
    }
    await app.stop();
  });
});
