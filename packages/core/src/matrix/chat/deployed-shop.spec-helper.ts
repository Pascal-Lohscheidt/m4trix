import { Schema as S } from 'effect';
import { expect, vi } from 'vitest';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import type { NetworkLogger } from '../logger.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import { type Chat, type CreateChatOptions, createChat } from './create-chat.js';
import { gate } from './support-chat.spec-helper.js';
import { lines, network } from './test-page.spec-helper.js';

type Handler = (request: Request) => Promise<Response>;

/** Which of the servers that take requests gets this one. */
export type Balancer = (request: Request, servers: ReadonlyArray<string>) => string;

/** One after the other. */
const inTurn = (): Balancer => {
  let count = 0;
  return (_request, servers) => servers[count++ % servers.length] as string;
};

/**
 * A shop with one address, behind which a server takes the place of another one while its pages are
 * open. Its agent can give money back, which `pays`, once the user has allowed it, and can `look`.
 */
export function testShop(afterEach: (fn: () => Promise<void>) => void) {
  const apps: RunningNetwork[] = [];
  const pages: Chat[] = [];
  afterEach(async () => {
    for (const page of pages.splice(0)) page.close();
    await Promise.all(apps.splice(0).map((app) => app.stop()));
  });

  return async (
    names: ReadonlyArray<string>,
    script: ModelScript,
    {
      pays = Promise.resolve(),
      balancer = inTurn(),
      endpoint,
    }: {
      readonly pays?: Promise<void>;
      readonly balancer?: Balancer;
      readonly endpoint?: ChatEndpointOptions;
    } = {},
  ) => {
    const store = createInMemoryNetworkStore({ durable: true });
    const refunded: string[] = [];
    /** Opened when a server that stops waits for the tool that pays. */
    const isWaitedFor = gate();
    const start = async (by: string, script: ModelScript) => {
      const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
        .input(S.Struct({ amount: S.Number }))
        .output(S.String)
        .needsApproval()
        .define(({ input, once, signal }) =>
          once('pay', async () => {
            signal.addEventListener('abort', isWaitedFor.open);
            refunded.push(`${input.amount} by ${by}`);
            await pays;
            return `${input.amount} refunded by ${by}`;
          }),
        );
      const look = Tool.of({ name: 'look', description: 'Looks around' })
        .input(S.Struct({}))
        .output(S.String)
        .define(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return `seen by ${by}`;
        });
      const model = scriptedModel(script);
      const logger = {
        warn: vi.fn<Required<NetworkLogger>['warn']>(),
        error: vi.fn<Required<NetworkLogger>['error']>(),
      };
      const agent = LoopAgent.of('support', { model, tools: [refund, look], maxSteps: 1_000 });
      const app = await LoopAgent.network(agent, { store, name: 'shop', logger }).start();
      apps.push(app);
      return { name: by, app, model, logger, fetch: chatEndpoint(app, endpoint).fetch };
    };
    type Server = Awaited<ReturnType<typeof start>>;

    const servers = new Map<string, Server>();
    for (const name of names) servers.set(name, await start(name, script));
    /** Those that get requests. */
    const ready = new Set(names);
    const serverOf = (name: string): Server => servers.get(name) as Server;
    /** Which server has got which message, and what it said. */
    const got: Array<{ by: string; runId: string | null; status: number }> = [];
    const balance: Handler = async (request) => {
      const by = balancer(request, [...ready]);
      const runId = new URL(request.url).searchParams.get('run');
      const response = await serverOf(by).fetch(request);
      if (request.method === 'POST' && !request.headers.has('last-event-id')) {
        got.push({ by, runId, status: response.status });
      }
      return response;
    };
    const line = network(balance);

    const openPage = async (options: Partial<CreateChatOptions> = {}, status = 'ready') => {
      const chat = createChat({ url: '/api/chat?chat=42', fetch: line.fetch, ...options });
      pages.push(chat);
      /** What the user sees, one after the other. */
      const showed: string[][] = [];
      chat.subscribe(() => {
        const { status, messages, error } = chat.getSnapshot();
        const now = [error ? `${status} (${error.message})` : status, ...lines(messages)];
        if (`${now}` !== `${showed.at(-1)}`) showed.push(now);
      });
      const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 5 });
      const page = {
        chat,
        showed,
        last: () => lines(chat.getSnapshot().messages),
        /** Each status that it had, from the entry `from` of `showed` on. */
        statuses: (from = 0) => {
          const all = showed.slice(from).map(([status]) => status);
          return all.filter((it, i) => it !== all[i - 1]);
        },
        untilStatus: (status: string) =>
          until(() => expect(chat.getSnapshot().status).toBe(status)),
        untilSays: (text: string) => until(() => expect(page.last().join('\n')).toContain(text)),
        call: () =>
          chat
            .getSnapshot()
            .messages.flatMap(({ parts }) => [...parts])
            .find((part): part is ChatToolPart => part.type === 'tool-call') as ChatToolPart,
      };
      await page.untilStatus(status);
      return page;
    };

    /**
     * Starts the server `next`, and stops `old` once that is there. With `isLate` the requests still
     * go to the old one while it stops, and for a while after that, as with a load balancer that is
     * behind.
     */
    const replace = async (
      old: string,
      next: string,
      script: ModelScript,
      { isLate }: { readonly isLate: boolean },
    ): Promise<Server> => {
      const server = await start(next, script);
      servers.set(next, server);
      ready.add(next);
      if (!isLate) ready.delete(old);
      await serverOf(old).app.stop();
      if (isLate) await new Promise((resolve) => setTimeout(resolve, 300));
      ready.delete(old);
      return server;
    };

    return { serverOf, servers, got, openPage, replace, refunded, isWaitedFor: isWaitedFor.opened };
  };
}
