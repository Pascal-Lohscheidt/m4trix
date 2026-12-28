import { ChatError } from './chat-error.js';
import {
  type ChatRequestOptions,
  newId,
  parseJson,
  patience,
  piecesOf,
  request,
} from './chat-request.js';
import { CHAT_RUNS, RunEndName } from './event-names.js';
import { isRunEnd, type RunEndEvent } from './page-events.js';
import { type SseFrame, sseParser } from './sse-parser.js';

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

/** A server says something every few seconds (its heartbeat). After this long the line is dead. */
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
 * When the connection is lost it goes on where it was, waiting longer after each try, for up to a
 * minute. It counts as lost when no answer begins within 30 seconds, and after 45 seconds without a
 * sign, for which the endpoints have their `heartbeat`. When it is lost before the server has said
 * that the run began, or the run waited for its turn in a server that is gone, the start event is
 * sent again. That does not begin a second run: each call has an `Idempotency-Key` of its own, by
 * which the server knows it again. For one that outlives the page, give the header in `headers`.
 * Nothing is sent before you read.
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

type How = {
  /**
   * The start event has this key. Until the server had it, who called this has to send it again;
   * after that it is sent again as long as `maySendAgain`, and when it may not, the iteration ends.
   */
  readonly once?: { readonly key: string; readonly maySendAgain: () => boolean };
  /** Follows the whole chat after `lastEventId`, not a run: until somebody ends that. */
  readonly isOfChat?: boolean;
};

/** Like `followRun`, piece by piece, with positions that no event came with. */
export async function* follow(
  url: string,
  { start, lastEventId, signal, ...requests }: FollowRunOptions,
  { once, isOfChat }: How = {},
): AsyncGenerator<Followed, void, void> {
  let position = lastEventId;
  const idempotencyKey = once?.key ?? newId();
  /** Whether the start event may be sent again: not when events would come a second time. */
  let canSendAgain = lastEventId === undefined && !once;
  const patient = patience();
  /** How often the server did not know how the run goes on, one time after the other. */
  let misses = 0;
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
    /** The server does not know how the run goes on. Another one may, or this one in a moment. */
    let isMiss = false;
    /** The run waited for its turn, and there is none any more. */
    let isGone = false;
    try {
      const response = await request(
        url,
        {
          method: isOfChat ? 'GET' : 'POST',
          signal,
          headers: {
            // Over that of the page: who accepts only JSON begins a run without a stream.
            Accept: 'text/event-stream',
            ...(position ? { 'Last-Event-ID': position } : { 'Content-Type': 'application/json' }),
          },
          ...(!position && { body: JSON.stringify(start ?? {}), idempotencyKey }),
        },
        requests,
      );
      if (response.status === 204) return;
      let isFirst = true;
      for await (const frames of framesOf(response, signal)) {
        const events: FollowedEvent[] = [];
        for (const { id, data } of frames) {
          const isBegin = position === undefined && data === undefined;
          const isWaiting = isBeforeRun(position);
          if (id !== undefined && id !== position) {
            misses = 0;
            position = id;
          }
          if (isBegin) {
            canSendAgain = true;
            yield { events, lastEventId: position };
          }
          const event = data === undefined ? undefined : eventIn(data);
          if (!event) continue;
          if (isCutOff(event) && position !== undefined && misses < TRIES_TO_FIND) isMiss = true;
          else if (isWaiting && isShutDown(event) && canSendAgain) isGone = true;
          else events.push(event);
        }
        // A server begins with a comment, and on the line of a chat with which runs go on. That says
        // that it is there, not that it gets any further.
        const isHello = isOfChat && events.every(({ name }) => name === CHAT_RUNS);
        if (!isMiss && (frames.length > 0 ? !isHello : !isFirst)) patient.reset();
        isFirst = false;
        if (events.length > 0) {
          if (position === undefined) canSendAgain = false;
          yield { events, lastEventId: position };
        }
        if (!isOfChat && events.some(isTheEnd)) return;
        if (isMiss) break;
      }
    } catch (error) {
      lost = error as ChatError;
      isGone = lost.code === 'run_not_found' && isBeforeRun(position) && canSendAgain;
      if (lost.kind !== 'disconnected' && !isServerError(lost) && !isGone) throw lost;
    }
    if (signal?.aborted) return;
    if (isGone) position = undefined;
    if (isMiss) misses += 1;
    const isLost = lost.kind === 'disconnected' || isGone;
    if (position === undefined && !(isLost && canSendAgain)) throw lost;
    if (!(await patient.wait(lost, signal))) throw lost;
    if (position === undefined && once?.maySendAgain() === false) return;
  }
}

const isServerError = ({ status = 0 }: ChatError): boolean => status >= 500;

/** Whether a position is that before the first event of a run, which waits for its turn. */
const isBeforeRun = (position: string | undefined): boolean => /\/~[^/]*$/.test(position ?? '');

/** The end of a run with its server. */
const isShutDown = (event: FollowedEvent): boolean =>
  isTheEnd(event) && event.name === RunEndName.cancelled && event.payload.reason === 'shutdown';

/** The end of the run the stream is about, not of one begun in it. */
export const isTheEnd = (event: FollowedEvent): event is FollowedEvent & RunEndEvent =>
  isRunEnd(event) && event.meta?.parentRunId === undefined;

/** The server could not say how the run goes on. That ends its answer, but maybe not the run. */
export const isCutOff = (event: FollowedEvent): boolean =>
  isTheEnd(event) &&
  event.name === RunEndName.failed &&
  ['run-unavailable', 'stream-error'].includes(event.payload.error.kind);

/** The frames of an answer, as many at a time as came. */
async function* framesOf(
  response: Response,
  signal: AbortSignal | undefined,
): AsyncGenerator<SseFrame[], void, void> {
  const type = response.headers.get('content-type');
  if (!response.body || !type?.includes('text/event-stream')) {
    response.body?.cancel().catch(() => {});
    throw new ChatError('refused', `The server answered with ${type}, not with a stream`, {
      status: response.status,
    });
  }
  const parse = sseParser();
  for await (const piece of piecesOf(response, SILENCE, signal)) yield parse(piece);
}
