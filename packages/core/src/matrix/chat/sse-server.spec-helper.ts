import { sseEventId } from '../io/expose.js';
import { formatSSE } from '../io/protocols/sse.js';
import type { FollowedEvent } from './follow-run.js';

/** What a page asked for. */
export type Asked = {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal | null | undefined;
};

/** An answer in the making: `send` text, then `end` it, or `cut` the connection. */
export type OpenAnswer = {
  readonly response: Response;
  send(...pieces: Array<string | Uint8Array>): void;
  end(): void;
  cut(): void;
  /** Whether the page has hung up. */
  isClosed(): boolean;
};

export function openAnswer(type = 'text/event-stream'): OpenAnswer {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    start: (it) => {
      controller = it;
    },
    cancel: () => {
      closed = true;
    },
  });
  return {
    response: new Response(body, { headers: { 'Content-Type': type } }),
    send: (...pieces) => {
      for (const piece of pieces) {
        controller.enqueue(typeof piece === 'string' ? encoder.encode(piece) : piece);
      }
    },
    end: () => controller.close(),
    cut: () => controller.error(new TypeError('network error')),
    isClosed: () => closed,
  };
}

/** An answer that says `text` and is over. */
export const stream = (...text: string[]): Response => {
  const answer = openAnswer();
  answer.send(...text);
  answer.end();
  return answer.response;
};

/** An answer whose connection is lost after `text`. */
export const lostAfter = (...text: string[]): Response => {
  const answer = openAnswer();
  // The first piece is read before the line goes dead.
  answer.send(...text);
  setTimeout(() => answer.cut(), 1);
  return answer.response;
};

/** A `fetch` that gives one answer after the other; an `Error` is thrown. */
export function answering(...answers: Array<Response | Error | (() => Response)>) {
  const asked: Asked[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const { method, signal, body } = init;
    const headers = Object.fromEntries(new Headers(init.headers));
    asked.push({ url, method, signal, headers, body: body && JSON.parse(String(body)) });
    const answer = answers.shift();
    if (!answer) throw new Error(`Nobody expected request ${asked.length}`);
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer() : answer;
  };
  return { fetch, asked };
}

/** Events of the run `run-1`, as the server sends them. */
export const event = (
  name: string,
  payload: unknown = {},
  meta: Partial<FollowedEvent['meta']> = {},
): FollowedEvent => ({
  name,
  meta: { runId: 'run-1', contextId: 'chat', eventId: name, ...meta },
  payload,
});

export const positionOf = ({ meta }: FollowedEvent): string => sseEventId(meta) as string;

/** A durable event: with its position. */
export const durable = (it: FollowedEvent): string => formatSSE(it, { id: positionOf(it) });

/** A transient one, without. */
export const transient = (it: FollowedEvent): string => formatSSE(it);

/** The first thing a server says of a run it has begun. */
export const begun = 'id: chat/run-1/start\n\n';

export const completed = event('m4trix:run.completed', { reason: 'agent', agentId: 'a' });

/** The server does not know how the run goes on (`run-unavailable`, `stream-error`). */
export const cutOff = (kind: string): FollowedEvent =>
  event(
    'm4trix:run.failed',
    { error: { name: 'Error', message: kind, kind } },
    { eventId: undefined },
  );
