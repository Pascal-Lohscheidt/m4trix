import type { RunningNetwork } from '../agent-network/running-network.js';
import { Say, type Talk } from '../agent-network/when-busy.spec-helper.js';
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

/**
 * An app, whose requests share a plane, and `network.expose`, where every request has one of its own.
 */
export const worlds: ReadonlyArray<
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
      stop: (runId) => endpoint.cancelHandler()(new Request(url({ runId }), { method: 'DELETE' })),
    };
  },
]);
