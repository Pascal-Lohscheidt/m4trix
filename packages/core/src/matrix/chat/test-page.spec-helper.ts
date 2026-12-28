import type { ModelScript } from '../../testing/scripted-model.js';
import type { NetworkStartOptions, RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatMessage } from './chat-message.js';
import { type Chat, type ChatSnapshot, type CreateChatOptions, createChat } from './create-chat.js';
import { supportChat } from './support-chat.spec-helper.js';

type Handler = (request: Request) => Promise<Response>;

/** Handles one request in place of the server. */
export type Trouble = (request: Request, server: Handler) => Promise<Response>;

const offline = (): never => {
  throw new TypeError('Failed to fetch');
};

/** The answer, unless the page gives up on it before: then the server sees that it has left. */
function untilAborted(
  answer: Promise<Response>,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
      answer.then(({ body }) => body?.cancel()).catch(() => {});
    });
    answer.then(resolve, reject);
  });
}

/** What lies between a page and a server, and all that can go wrong there. */
export function network(server: Handler) {
  const troubles: Array<{ method: string; trouble: Trouble }> = [];
  const lines = new Set<() => void>();
  const asked: Array<{ method: string; url: string; body: string; lastEventId: string | null }> =
    [];
  let isDown = false;

  /** A line that can be cut: the server's side then sees that the client is gone. */
  const connect = async (request: Request, signal: AbortSignal | null | undefined) => {
    const [next] = troubles;
    const isDue = next?.method === request.method;
    if (isDue) troubles.shift();
    const response = await untilAborted(
      isDue ? next.trouble(request, line.server) : line.server(request),
      signal,
    );
    if (!response.body) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const hangUp = (): void => {
          lines.delete(cut);
          signal?.removeEventListener('abort', abort);
        };
        const end = (reason: Error) => {
          hangUp();
          controller.error(reason);
          reader.cancel().catch(() => {});
        };
        const cut = (): void => end(new TypeError('network error'));
        const abort = (): void => end(new DOMException('Aborted', 'AbortError'));
        lines.add(cut);
        signal?.addEventListener('abort', abort);
        const pass = async (): Promise<void> => {
          for (;;) {
            const { done, value } = await reader.read();
            if (!lines.has(cut)) return;
            if (done) break;
            controller.enqueue(value);
          }
          hangUp();
          controller.close();
        };
        pass().catch(cut);
      },
      cancel: () => reader.cancel(),
    });
    return new Response(body, response);
  };

  const line = {
    server,
    asked,
    fetch: async (url: string, init: RequestInit): Promise<Response> => {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (isDown) offline();
      const { signal, ...rest } = init;
      const request = new Request(new URL(url, 'http://test'), rest);
      const lastEventId = request.headers.get('last-event-id');
      asked.push({ method: request.method, url, body: String(init.body ?? ''), lastEventId });
      return connect(request, signal);
    },
    /** What was sent to start a run. */
    starts: () => asked.filter(({ body }) => body !== '').map(({ body }) => JSON.parse(body)),
    /** The next request with this method goes wrong. */
    next: (method: string, trouble: Trouble) => {
      troubles.push({ method, trouble });
    },
    /** How many lines are open. */
    count: () => lines.size,
    /** Nothing goes wrong any more. */
    clear: () => {
      troubles.length = 0;
    },
    cut: () => {
      for (const it of [...lines]) it();
    },
    /** Cuts all lines; nothing gets through until `up()`. */
    down: () => {
      isDown = true;
      line.cut();
    },
    up: () => {
      isDown = false;
    },
  };
  return line;
}

/** The request never gets to the server. */
export const lostOnTheWay: Trouble = async () => offline();

/** The server has the request, but its answer is lost. */
export const answerLost: Trouble = async (request, server) => {
  const response = await server(request);
  await response.body?.cancel();
  return offline();
};

/** The server has the request, but only the first `bytes` of its answer arrive. */
export const cutAfter =
  (bytes: number): Trouble =>
  async (request, server) => {
    const response = await server(request);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let left = bytes;
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const { value, done } = await reader.read();
        if (done) return controller.close();
        if (value.length < left) {
          left -= value.length;
          return controller.enqueue(value);
        }
        if (left > 0) controller.enqueue(value.slice(0, left));
        await reader.cancel();
        // What came is read before the line is dead.
        await new Promise((resolve) => setTimeout(resolve, 1));
        controller.error(new TypeError('network error'));
      },
    });
    return new Response(body, response);
  };

export const answers =
  (status: number, body: unknown = {}, headers: Record<string, string> = {}): Trouble =>
  async () =>
    Response.json(body, { status, headers });

const never = new Promise<never>(() => {});

/** The request never gets to the server, and nobody says so. */
export const noAnswer: Trouble = () => never;

/** The server has the request, but its answer never comes. */
export const answerStuck: Trouble = async (request, server) => {
  const response = await server(request);
  await response.body?.cancel();
  return never;
};

/** Of the answer come the headers and the first `bytes`, and then nothing any more. */
export const silentAfter =
  (bytes: number): Trouble =>
  async (request, server) => {
    const response = await server(request);
    if (!response.body) return response;
    const reader = response.body.getReader();
    let left = bytes;
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const { value, done } = left > 0 ? await reader.read() : await never;
        if (done) return controller.close();
        controller.enqueue(value.slice(0, left));
        left -= value.length;
      },
      cancel: () => reader.cancel(),
    });
    return new Response(body, response);
  };

/** The server has the request, but its answer takes a while. */
export const answerLate =
  (millis: number): Trouble =>
  async (request, server) => {
    const response = await server(request);
    await new Promise((resolve) => setTimeout(resolve, millis));
    return response;
  };

/** The server has the request, but something on the way back says `status`. */
export const answeredWith =
  (status: number): Trouble =>
  async (request, server) => {
    await (await server(request)).body?.cancel();
    return new Response('<html>', { status, headers: { 'content-type': 'text/html' } });
  };

/** Something on the way answers the request itself, with a page. */
export const answersPage: Trouble = async () =>
  new Response('<html>Log in</html>', { headers: { 'content-type': 'text/html' } });

/** The request takes a while to get to the server. */
export const slow =
  (millis: number): Trouble =>
  async (request, server) => {
    await new Promise((resolve) => setTimeout(resolve, millis));
    return server(request);
  };

/** A server with a scripted agent, and pages that show its chats. */
export function testPages(afterEach: (fn: () => Promise<void>) => void) {
  const apps: RunningNetwork[] = [];
  const pages: Chat[] = [];
  afterEach(async () => {
    for (const page of pages.splice(0)) page.close();
    await Promise.all(apps.splice(0).map((app) => app.stop()));
  });

  return async (
    script: ModelScript,
    options?: ChatEndpointOptions,
    tools?: Parameters<typeof supportChat>[2],
    name?: string,
    store?: AgentNetworkStore,
    start?: NetworkStartOptions,
  ) => {
    const support = supportChat(script, store, tools, name);
    const app = await support.network.start(start);
    apps.push(app);
    const line = network(chatEndpoint(app, options).fetch);

    let current = app;
    /** Stops the server, or lets it die, and starts another one with the same store. */
    const restart = async (more: ModelScript, { isKilled = false } = {}) => {
      line.down();
      const next = supportChat(more, support.store, undefined, name);
      if (!isKilled) await apps.splice(apps.indexOf(current), 1)[0]?.stop();
      current = await next.network.start();
      apps.push(current);
      line.server = chatEndpoint(current, options).fetch;
      line.up();
      return { ...next, app: current };
    };

    const openPage = (more: Partial<CreateChatOptions> = {}) => {
      const chat = createChat({ url: '/api/chat?chat=42', fetch: line.fetch, ...more });
      pages.push(chat);
      const history: ChatSnapshot[] = [];
      const leave = chat.subscribe(() => history.push(chat.getSnapshot()));
      /** Resolves with the first snapshot, from now on, of which `is` holds. */
      const until = (is: (snapshot: ChatSnapshot) => boolean): Promise<ChatSnapshot> =>
        new Promise((resolve) => {
          const look = (): void => {
            const snapshot = chat.getSnapshot();
            if (!is(snapshot)) return;
            stopLooking();
            resolve(snapshot);
          };
          const stopLooking = chat.subscribe(() => look());
          look();
        });
      return {
        chat,
        history,
        leave,
        until,
        untilSays: (text: string) => until((it) => lines(it.messages).join('\n').includes(text)),
        untilStatus: (status: string) => until((it) => it.status === status),
        lines: () => lines(chat.getSnapshot().messages),
      };
    };
    return { ...support, app, line, openPage, restart };
  };
}

/** The messages as lines: `user: Hi`, `assistant: Hello.`; a call and a turn cut off by its state. */
export const lines = (messages: ReadonlyArray<ChatMessage>): string[] =>
  messages.map((message) => {
    const { role, parts } = message;
    const said = parts.map((part): string => {
      if (part.type === 'tool-call') return `[${part.state}]`;
      if (part.type === 'file') return `(${part.filename ?? part.mediaType})`;
      return part.text;
    });
    if (role === 'assistant' && /failed|cancelled/.test(message.status)) {
      said.push(`(${message.status})`);
    }
    return `${role}: ${said.join(' ')}`;
  });
