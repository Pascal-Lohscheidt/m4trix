import type { RunningNetwork } from '../agent-network/running-network.js';
import { Say, type Talk, type TalkOptions } from '../agent-network/when-busy.spec-helper.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import { openPage, type Page } from './page.spec-helper.js';
import {
  registerSSEStream,
  type SseProxyConsumerOptions,
  type SseProxyHandle,
} from './proxy-consumer.js';

/** To be called after each test: closes the pages and the apps that `worlds` have opened. */
export async function cleanUp(): Promise<void> {
  for (const clean of cleanUps.splice(0)) await clean();
}
const cleanUps: Array<() => Promise<unknown>> = [];

const url = (params: Record<string, string>): string =>
  `http://test/api?${new URLSearchParams(params)}`;

const paramOf = (request: Request, name: string): string =>
  new URL(request.url).searchParams.get(name) ?? crypto.randomUUID();

export type World = {
  readonly api: SseProxyHandle;
  readonly send: (
    text: string,
    options?: {
      contextId?: string;
      runId?: string;
      user?: string;
      signal?: AbortSignal;
      /** Its `Idempotency-Key`. */
      key?: string;
      /** It wants to know which run that is, and no stream. */
      isAlone?: boolean;
    },
  ) => Page;
  readonly comeBack: (lastEventId: string, user?: string) => Page;
  readonly stop: (runId: string) => Promise<Response>;
  readonly app: RunningNetwork | undefined;
};

type OpenWorld = (talk: Talk, options: SseProxyConsumerOptions) => Promise<World>;

/** `apis` get the requests, one after the other; the last one gets all that come after. */
function openWorld(
  talk: Talk,
  apis: readonly [SseProxyHandle, ...SseProxyHandle[]],
  app: RunningNetwork | undefined,
): World {
  const endpoints = apis.map((api) =>
    FetchEndpoint.from(api, {
      requestToContextId: (request) => paramOf(request, 'chat'),
      requestToRunId: (request) => paramOf(request, 'run'),
    }),
  );
  const nextEndpoint = () =>
    (endpoints.length > 1 ? endpoints.shift() : endpoints[0]) as (typeof endpoints)[number];
  const headers = (user: string | undefined) => ({ ...(user && { 'x-user': user }) });
  const pages: Page[] = [];
  const open = (request: Request, signal?: AbortSignal): Page => {
    const page = openPage(nextEndpoint().handler(), request, signal);
    pages.push(page);
    return page;
  };
  cleanUps.unshift(async () => {
    talk.releaseAll();
    for (const page of pages) page.leave();
  });
  return {
    api: apis[0],
    app,
    send: (text, { contextId = 'c', runId, user, signal, key, isAlone } = {}) =>
      open(
        new Request(url({ chat: contextId, ...(runId && { run: runId }) }), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...headers(user),
            ...(key && { 'Idempotency-Key': key }),
            ...(isAlone && { accept: 'application/json' }),
          },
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
    stop: (runId) =>
      nextEndpoint().cancelHandler()(new Request(url({ runId }), { method: 'DELETE' })),
  };
}

const consumerOf = (options: SseProxyConsumerOptions) =>
  registerSSEStream({
    triggerEvents: [Say],
    auth: ({ request }) => {
      const user = request?.headers.get('x-user');
      return { allowed: true, ...(user && { principal: { id: user } }) };
    },
    ...options,
  });

/** The options are for the talk that it needs. */
type NamedWorld = readonly [string, OpenWorld, TalkOptions];

/**
 * An app, whose requests share a plane, and `network.expose`, where every request has one of its own.
 */
export const worlds: readonly NamedWorld[] = [
  [
    'app.expose',
    async (talk, options) => {
      const app = await talk.network.start();
      cleanUps.push(() => app.stop());
      return openWorld(talk, [app.expose(consumerOf(options))], app);
    },
    {},
  ],
  [
    'network.expose',
    async (talk, options) => openWorld(talk, [talk.network.expose(consumerOf(options))], undefined),
    {},
  ],
];

/**
 * And two processes with one store: the first request gets to one of them, and all that come later to
 * the other one.
 */
export const worldsAndProcesses: readonly NamedWorld[] = [
  ...worlds,
  [
    'two processes',
    async (talk, options) => {
      const [one, other] = [await talk.network.start(), await talk.inAnotherProcess().start()];
      cleanUps.push(() => Promise.all([one.stop(), other.stop()]));
      const consumer = consumerOf(options);
      return openWorld(talk, [one.expose(consumer), other.expose(consumer)], one);
    },
    { isShared: true },
  ],
];
