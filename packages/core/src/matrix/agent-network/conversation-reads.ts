import { Effect, Schedule } from 'effect';
import type { ConversationTail } from './conversation-tail.js';
import {
  beginningId,
  type EventPosition,
  type ParsedPosition,
  parseSseEventId,
  sseEventId,
} from './event-position.js';
import { storeKeyOf } from './history.js';
import { isTransientEvent } from './plane-internals.js';
import { PositionNotFoundError } from './run-errors.js';
import { isRunEndEnvelope } from './run-lifecycle.js';
import type { RunPlaces } from './run-places.js';
import type { Conversation, RunRegistry } from './run-registry.js';
import type {
  AgentNetworkStore,
  EventPage,
  ReadContextOptions,
  StoredEvent,
} from './stores/agent-network-store.js';

/** Reading the log of a conversation for who follows it: finding a position, and going on from it. */

/** How many events are read at once. */
const PAGE = 100;

/** How often a read is tried before it has failed, and the first pause in between. It doubles. */
const READ_ATTEMPTS = 5;
const READ_RETRY_BASE = '100 millis';

/**
 * Tries `read` again a few times when it fails. The first time at once, in the same tick. `signal`
 * makes it give up, and reject.
 */
export const persistently = <A>(read: () => Promise<A>, signal?: AbortSignal): Promise<A> =>
  Effect.runPromise(
    Effect.tryPromise({ try: read, catch: (error) => error }).pipe(
      Effect.retry({
        schedule: Schedule.exponential(READ_RETRY_BASE),
        times: READ_ATTEMPTS - 1,
      }),
    ),
    { signal },
  );

/** The log of a conversation. */
export type ConversationLog = {
  readonly store: AgentNetworkStore;
  readonly conversation: Conversation;
  /** Ends every read of it that goes on, which rejects then. */
  readonly signal?: AbortSignal;
};

/** The log, and who knows the runs that go on in the conversation. */
type LiveLog = ConversationLog & {
  readonly registry: RunRegistry;
  readonly takerOf: RunPlaces['takerOf'];
};

/** Reads a page of the conversation. */
async function readPage(
  { store, conversation, signal }: ConversationLog,
  options: ReadContextOptions,
): Promise<EventPage> {
  const page = await persistently(
    () => store.readContext(storeKeyOf(conversation), options),
    signal,
  );
  if (page.events.length > 0 && page.after === undefined) {
    // Going on from there would begin again with the first event.
    throw new Error('The store returned a page with events and no `after`');
  }
  return page;
}

/** Reads what one run has in the conversation. */
export const readRun = ({ store, conversation, signal }: ConversationLog, runId: string) =>
  persistently(() => store.readRun(storeKeyOf(conversation), runId), signal);

/** A place in the log of a conversation, right after an event. */
export type LogPosition = {
  /** That event; `undefined`: the place is before the first one. */
  readonly after: EventPosition | undefined;
  /** What was read of the events after it. */
  readonly next: readonly StoredEvent[];
  /** Where the log goes on after those; `undefined`: with its first event. */
  readonly cursor: string | undefined;
};

/** Before the first event. */
const BEGINNING: LogPosition = { after: undefined, next: [], cursor: undefined };

/**
 * Reads the conversation backwards to its newest event that is `wanted`, or to its beginning. Asks
 * `isThere` whether there is one before it reads more than a page: it may be long.
 */
async function lookBack(
  log: ConversationLog,
  wanted: (event: StoredEvent) => boolean,
  isThere: () => Promise<boolean>,
): Promise<LogPosition> {
  let next: readonly StoredEvent[] = [];
  let cursor: string | undefined;
  let before: string | undefined;
  for (;;) {
    const isFirst = before === undefined;
    const page = await readPage(log, { limit: PAGE, ...(before !== undefined && { before }) });
    if (page.events.length > 0) {
      next = page.events;
      cursor = page.after;
    }
    for (let index = page.events.length - 1; index >= 0; index--) {
      const event = page.events[index] as StoredEvent;
      if (!wanted(event)) continue;
      return { after: positionOf(event), next: page.events.slice(index + 1), cursor };
    }
    before = page.before;
    if (before === undefined || (isFirst && !(await isThere()))) {
      return { after: undefined, next, cursor };
    }
  }
}
const positionOf = ({ meta: { contextId, runId, eventId } }: StoredEvent): EventPosition => ({
  contextId,
  runId,
  eventId,
});

/** Whether the run has the event: known after one read, however long the conversation is. */
const hasEvent = async (log: ConversationLog, { runId, eventId }: EventPosition) =>
  (await readRun(log, runId)).some(({ meta }) => meta.eventId === eventId);

/**
 * Where a conversation is now: whatever is told of its runs from this call on comes after it, also
 * when the store has it already.
 */
export async function findNow(log: LiveLog): Promise<LogPosition> {
  const told = new Set<string | undefined>();
  const writers = new Set<() => string | undefined>();
  const stopWatching = log.registry.watch(log.conversation, ({ plane, run }) => {
    const stopListening = run.listen(({ name, meta }) => {
      if (!isTransientEvent(plane, name)) told.add(meta.eventId);
    });
    writers.add(run.writing);
    return () => {
      stopListening();
      writers.delete(run.writing);
    };
  });
  const isNew = ({ meta: { eventId } }: StoredEvent): boolean =>
    told.has(eventId) || [...writers].some((writing) => writing() === eventId);
  try {
    const { events, after } = await readPage(log, { limit: 1 });
    const [newest] = events;
    // Mostly nothing has happened meanwhile, nor is about to.
    if (told.size === 0 && [...writers].every((writing) => writing() === undefined)) {
      return newest ? { after: positionOf(newest), next: [], cursor: after } : BEGINNING;
    }
    // Read again, so all that was told is in it. What others write may be in between.
    let next: readonly StoredEvent[] = [];
    let cursor: string | undefined;
    let before: string | undefined;
    for (;;) {
      const page = await readPage(log, { limit: PAGE, ...(before !== undefined && { before }) });
      cursor ??= page.after;
      const first = page.events.findIndex(isNew);
      const last = page.events[first < 0 ? page.events.length - 1 : first - 1];
      if (first >= 0) next = [...page.events.slice(first), ...next];
      if (last) return { after: positionOf(last), next, cursor };
      before = page.before;
      if (before === undefined) return { after: undefined, next, cursor };
    }
  } finally {
    stopWatching();
  }
}

/** Where the event is in the conversation, or `PositionNotFoundError`. */
async function findEvent(log: ConversationLog, event: EventPosition): Promise<LogPosition> {
  const { contextId } = log.conversation;
  const { runId, eventId } = event;
  if (event.contextId === contextId && eventId !== undefined) {
    const found = await lookBack(
      log,
      ({ meta }) => meta.eventId === eventId && meta.runId === runId,
      () => hasEvent(log, event),
    );
    if (found.after) return found;
  }
  throw new PositionNotFoundError(contextId);
}

/** The place before an event of the conversation, if that is there. */
async function findBefore(
  log: ConversationLog,
  event: Required<EventPosition>,
): Promise<LogPosition | undefined> {
  const { runId, eventId } = event;
  let isFound = false;
  const found = await lookBack(
    log,
    ({ meta }) => {
      if (isFound) return true;
      isFound = meta.eventId === eventId && meta.runId === runId;
      return false;
    },
    () => hasEvent(log, event),
  );
  return isFound ? found : undefined;
}

/**
 * The place before the event that a run begins with (`idBefore`), or `PositionNotFoundError`. A run
 * that waits for its turn has none in the store yet: it will come after all there is now.
 */
async function findBeginning(log: LiveLog, event: Required<EventPosition>): Promise<LogPosition> {
  const { contextId, principalId } = log.conversation;
  if (event.contextId !== contextId) throw new PositionNotFoundError(contextId);
  // While it waited, nobody could know that another run would take it.
  const taker = log.registry.whereTo(event.runId);
  const isTaken = taker?.contextId === contextId && taker.principalId === principalId;
  const { runId } = isTaken ? taker : event;
  const { eventId } = event;
  // Looked at before the store is searched: the run may begin meanwhile.
  const running = log.registry.find(runId, principalId);
  const now = running && (await findNow(log));
  const found = await findBefore(log, { ...event, runId });
  if (found) return found;
  // One that was cancelled while it waited is not in the conversation.
  const { run, place } = running ?? {};
  if (now && (!run?.outcome() || place?.hasBegun() || run.steerer?.isTaken())) return now;
  const asked = { ...log.conversation, runId: event.runId };
  const elsewhere = running ? undefined : await log.takerOf(asked, eventId);
  const taken = elsewhere && (await findBefore(log, { eventId, ...elsewhere }));
  if (taken) return taken;
  throw new PositionNotFoundError(contextId);
}

/** The place an SSE id names. */
const findParsed = (log: LiveLog, position: ParsedPosition): Promise<LogPosition> =>
  position.isBefore ? findBeginning(log, position) : findEvent(log, position);

/**
 * The place an app names: an event by its meta or its SSE id, the conversation itself for the place
 * before its first event, or a cursor of the history.
 */
export async function findPosition(
  log: LiveLog,
  after: (Pick<EventPosition, 'contextId'> & Partial<EventPosition>) | string,
): Promise<LogPosition> {
  // One without an id is nowhere.
  if (typeof after !== 'string') return findId(log, sseEventId(after) ?? '');
  const { contextId } = log.conversation;
  if (after === beginningId(contextId)) return BEGINNING;
  const event = parseSseEventId(after);
  // Cursors may look like anything, so also like the id of an event of another conversation.
  return event?.contextId === contextId
    ? findParsed(log, event)
    : { after: undefined, next: [], cursor: after };
}

/** The place an SSE id names, or `PositionNotFoundError`. For ids that come from a client. */
export async function findId(log: LiveLog, id: string): Promise<LogPosition> {
  const { contextId } = log.conversation;
  if (id === beginningId(contextId)) return BEGINNING;
  const position = parseSseEventId(id);
  if (!position) throw new PositionNotFoundError(contextId);
  return findParsed(log, position);
}

let ticks = 0;
/** Tells what comes before what in this process: it is higher each time. */
export const tick = (): number => ++ticks;

/** What came of reading a log on. */
export type LogRead = {
  readonly events: readonly StoredEvent[];
  /** The log had no more when it was read. */
  readonly isAll: boolean;
  /** When that was (see `tick`): all that was stored before is in it, or was before it. */
  readonly asOf: number;
};

/** A place in the log of a conversation, as the store names it; `undefined` before the first event. */
export type LogPlace = string | undefined;

/** What the log of a conversation has after a place, and the place after that. */
export type LogPage = LogRead & {
  readonly to: LogPlace;
  /** When it was read, in epoch milliseconds. */
  readonly at: number;
};

/** Reads a conversation on from a place, or rejects with `PositionNotFoundError`. */
export async function readAfter(log: ConversationLog, place: LogPlace): Promise<LogPage> {
  const asOf = tick();
  const at = Date.now();
  if (place === undefined) {
    // There is no cursor before the first event: it has to be looked for.
    const isThere = async () => true;
    const { next, cursor } = await lookBack(log, () => false, isThere);
    return { events: next, isAll: next.length === 0, asOf, at, to: cursor };
  }
  const page = await readPage(log, { after: place, limit: PAGE });
  if (page.reset) throw new PositionNotFoundError(log.conversation.contextId);
  const { events, after: to = place } = page;
  return { events, isAll: events.length < PAGE, asOf, at, to };
}

/** Where the conversation ends now. */
export const readEnd = async (log: ConversationLog): Promise<LogPlace> =>
  (await readPage(log, { limit: 1 })).after;

/** What reads a log on, with each call what comes after the call before. */
export type LogReader = {
  /** `last`: the newest event of the log that who reads it has. */
  readonly readOn: (last: string | undefined) => Promise<LogRead>;
  /** Where it has read to in the conversation that others may add to; `undefined` if it is nowhere. */
  readonly place: () => { readonly at: LogPlace } | undefined;
};

/** Reads on from a place for others as well, when there are any. */
type SharedReads = Pick<ConversationTail, 'read' | 'end'>;

/**
 * Reads a conversation on from `position`. Rejects with `PositionNotFoundError` once the store does
 * not know the place any more.
 */
export function readOnFrom(
  log: ConversationLog,
  position: Promise<LogPosition>,
  shared?: SharedReads,
): LogReader {
  let place: { readonly at: LogPlace } | undefined;
  return {
    readOn: async () => {
      if (!place) {
        const { next, cursor } = await position;
        place = { at: cursor };
        if (next.length > 0) return { events: next, isAll: false, asOf: 0 };
      }
      const page = await (shared?.read(place.at) ?? readAfter(log, place.at));
      place = { at: page.to };
      return page;
    },
    place: () => place,
  };
}

/** Whether the run is over, as the last of its events says. */
const isRunOver = (runId: string, events: readonly StoredEvent[]): boolean =>
  events.some((event) => event.meta.runId === runId && isRunEndEnvelope(event));

/**
 * Reads what one run has in a conversation. While it does not go on here, it reads on with what
 * others find in the conversation: nobody tells of its events then.
 */
export function readOfRun(
  log: ConversationLog,
  runId: string,
  elsewhere?: { readonly shared: SharedReads; readonly isHere: () => boolean },
): LogReader {
  let place: { readonly at: LogPlace } | undefined;
  /** What the run had when that was before the place, or a moment after it. */
  let seen = new Set<string | undefined>();

  const readAll = async (last: string | undefined): Promise<LogRead> => {
    place = undefined;
    let asOf = tick();
    let events = await readRun(log, runId);
    if (elsewhere && !elsewhere.isHere() && !isRunOver(runId, events)) {
      const at = await elsewhere.shared.end();
      asOf = tick();
      events = await readRun(log, runId);
      place = { at };
      seen = new Set(events.map(({ meta }) => meta.eventId));
    }
    const index = events.findIndex(({ meta }) => meta.eventId === last);
    return { events: last === undefined ? events : events.slice(index + 1), isAll: true, asOf };
  };

  return {
    readOn: async (last) => {
      if (!elsewhere || !place || elsewhere.isHere()) return readAll(last);
      try {
        const { to, ...page } = await elsewhere.shared.read(place.at);
        place = { at: to };
        const isNew = ({ meta }: StoredEvent): boolean =>
          meta.runId === runId && !seen.has(meta.eventId);
        return { ...page, events: page.events.filter(isNew) };
      } catch (error) {
        // The conversation was deleted, and may have begun again.
        if (error instanceof PositionNotFoundError) return readAll(last);
        throw error;
      }
    },
    place: () => place,
  };
}
