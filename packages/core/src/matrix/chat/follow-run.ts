import { ChatError } from './chat-error.js';
import { type ChatRequestOptions, parseJson, pause, request, TRIES } from './chat-request.js';
import { isRunEnd, type RunEndEvent } from './page-events.js';
import { sseParser } from './sse-parser.js';

// This file goes into browser bundles.

/** An event of a run as it comes to the page. Its payload is JSON. */
export type FollowedEvent = {
  readonly name: string;
  readonly payload: unknown;
  readonly meta: {
    readonly runId: string;
    readonly contextId: string;
    readonly eventId?: string;
    /** The run that began this one: on the events of a stream with `children: true`. */
    readonly parentRunId?: string;
  };
  /** Where to go on from, once you have dealt with the event: the option of the same name. */
  readonly lastEventId?: string;
};

export type FollowRunOptions = ChatRequestOptions & {
  /** What starts the run: the JSON body that the endpoint takes, such as `userMessage('Hi')`. */
  readonly start?: unknown;
  /**
   * Starts nothing, but goes on after this position of a run: the `lastEventId` of an event, or
   * the one a page was loaded with.
   */
  readonly lastEventId?: string;
  /** Aborting it ends the iteration, without an error. The run goes on: stopping it is a request. */
  readonly signal?: AbortSignal;
};

/**
 * What one piece of the stream brought. The position at which a run begins comes by itself, before
 * its events: from then on the server has the start event.
 */
type Followed = {
  readonly events: ReadonlyArray<FollowedEvent>;
  readonly lastEventId: string | undefined;
};

/** A server says something every 15 seconds (its heartbeat). After this long the line is dead. */
const SILENCE = 45_000;

/** How often to ask again for a run the server does not know the end of. */
const TRIES_TO_FIND = 3;

/**
 * Starts a run over HTTP, or goes on with one, and gives its events up to the run-end event
 * (`isRunEnd`). For pages that keep a state of their own; a chat is easier with `createChat`.
 *
 * ```ts
 * for await (const event of followRun('/api/ask', { start: { question } })) {
 *   if (event.name === 'token') show(event.payload);
 * }
 * ```
 *
 * When the connection is lost it goes on where it was, waiting longer after each try. It counts as
 * lost after 45 seconds without a sign, for which the endpoints have their `heartbeat`. The start
 * event is sent once: when the connection is lost before the server has said that the run began,
 * nobody knows whether it did, and the iteration ends with an error. Nothing is sent before you
 * read.
 *
 * Throws `ChatError`: `refused` for an answer that is an error, `disconnected` when the server
 * could not be reached (again). A run that fails is not an error here: its last event says so.
 */
export async function* followRun(
  url: string,
  options: FollowRunOptions = {},
): AsyncGenerator<FollowedEvent, void, void> {
  for await (const { events } of follow(url, options)) {
    for (const event of events) {
      if (options.signal?.aborted) return;
      yield event;
    }
  }
}

/** Like `followRun`, piece by piece, with positions that no event came with. */
export async function* follow(
  url: string,
  { start, lastEventId, signal, ...requests }: FollowRunOptions,
): AsyncGenerator<Followed, void, void> {
  let position = lastEventId;
  let tries = 0;
  const seen = new Set<string>();

  /** Of a frame, the event that is new to the page. */
  const eventIn = (data: string): FollowedEvent | undefined => {
    const event = parseJson(data) as FollowedEvent | null | undefined;
    if (typeof event?.name !== 'string') return undefined;
    // Those of the run itself come after the position. Of the runs begun in it, all come again.
    const eventId = event.meta?.parentRunId && event.meta.eventId;
    if (eventId) {
      if (seen.has(eventId)) return undefined;
      seen.add(eventId);
    }
    return { ...event, ...(position !== undefined && { lastEventId: position }) };
  };

  while (!signal?.aborted) {
    let lost = new ChatError('disconnected', 'The connection was lost');
    let cutOff: Followed | undefined;
    try {
      const response = await request(
        url,
        {
          method: 'POST',
          signal,
          headers: position
            ? { 'Last-Event-ID': position }
            : { 'Content-Type': 'application/json' },
          body: position ? undefined : JSON.stringify(start ?? {}),
        },
        requests,
      );
      if (response.status === 204) return;
      for await (const frames of framesOf(response, signal)) {
        const events: FollowedEvent[] = [];
        for (const { id, data } of frames) {
          const isBegin = position === undefined && data === undefined;
          position = id ?? position;
          if (isBegin) yield { events, lastEventId: position };
          const event = data === undefined ? undefined : eventIn(data);
          if (!event) continue;
          if (isCutOff(event)) cutOff = { events: [event], lastEventId: position };
          else events.push(event);
        }
        if (events.length > 0 || !cutOff) tries = 0;
        if (events.length > 0) yield { events, lastEventId: position };
        if (events.some(isTheEnd)) return;
      }
    } catch (error) {
      lost = error as ChatError;
      if (lost.kind !== 'disconnected' && !isServerError(lost)) throw lost;
    }
    if (signal?.aborted) return;
    tries += 1;
    if (cutOff && (position === undefined || tries > TRIES_TO_FIND)) {
      yield cutOff;
      return;
    }
    if (tries > TRIES || (position === undefined && !isUntouched(lost))) throw lost;
    await pause(tries, signal);
  }
}

const isServerError = ({ status = 0 }: ChatError): boolean => status >= 500;

/** The server was stopping and says that it began nothing, so the start event may be sent again. */
const isUntouched = ({ code }: ChatError): boolean => code === 'network_stopped';

/** The end of the run the stream is about, not of one begun in it. */
export const isTheEnd = (event: FollowedEvent): event is FollowedEvent & RunEndEvent =>
  isRunEnd(event) && event.meta?.parentRunId === undefined;

/** The server could not say how the run goes on. That ends its answer, but maybe not the run. */
export const isCutOff = (event: FollowedEvent): boolean =>
  isTheEnd(event) &&
  event.name === 'm4trix:run.failed' &&
  ['run-unavailable', 'stream-error'].includes(event.payload.error.kind);

/** The frames of an answer, as many at a time as came. Ends when it is cut off, or silent. */
async function* framesOf(response: Response, signal: AbortSignal | undefined) {
  const type = response.headers.get('content-type');
  if (!response.body || !type?.includes('text/event-stream')) {
    await response.body?.cancel();
    throw new ChatError('refused', `The server answered with ${type}, not with a stream`, {
      status: response.status,
    });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parse = sseParser();
  const close = (): void => void reader.cancel().catch(() => {});
  signal?.addEventListener('abort', close);
  try {
    for (;;) {
      const silence = setTimeout(close, SILENCE);
      const { done, value } = await reader
        .read()
        .catch(() => ({ done: true, value: undefined }))
        .finally(() => clearTimeout(silence));
      if (done) return;
      yield parse(decoder.decode(value, { stream: true }));
    }
  } finally {
    signal?.removeEventListener('abort', close);
    close();
  }
}
