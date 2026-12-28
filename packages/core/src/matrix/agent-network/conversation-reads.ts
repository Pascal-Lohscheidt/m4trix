import { Effect, Schedule } from 'effect';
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
type LiveLog = ConversationLog & { readonly registry: RunRegistry };

/** Reads a page of the conversation. */
async function readPage(
  { store, conversation, signal }: ConversationLog,
  options: ReadContextOptions,
): Promise<EventPage> {
  const page = await persistently(
    () => store.readContext(storeKeyOf(conversation), options),
    signal,
  );
  if (page.events.length > 0 && page.head === undefined) {
    // Going on from there would begin again with the first event.
    throw new Error('The store returned a non-empty page without a head');
  }
  return page;
}

/** Reads what one run has in the conversation. */
const readRun = ({ store, conversation, signal }: ConversationLog, runId: string) =>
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
      cursor = page.head;
    }
    for (let index = page.events.length - 1; index >= 0; index--) {
      const event = page.events[index] as StoredEvent;
      if (!wanted(event)) continue;
      return { after: positionOf(event), next: page.events.slice(index + 1), cursor };
    }
    before = page.cursor;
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
    const { events, head } = await readPage(log, { limit: 1 });
    const [newest] = events;
    // Mostly nothing has happened meanwhile, nor is about to.
    if (told.size === 0 && [...writers].every((writing) => writing() === undefined)) {
      return newest ? { after: positionOf(newest), next: [], cursor: head } : BEGINNING;
    }
    // Read again, so all that was told is in it. What others write may be in between.
    let next: readonly StoredEvent[] = [];
    let cursor: string | undefined;
    let before: string | undefined;
    for (;;) {
      const page = await readPage(log, { limit: PAGE, ...(before !== undefined && { before }) });
      cursor ??= page.head;
      const first = page.events.findIndex(isNew);
      const last = page.events[first < 0 ? page.events.length - 1 : first - 1];
      if (first >= 0) next = [...page.events.slice(first), ...next];
      if (last) return { after: positionOf(last), next, cursor };
      before = page.cursor;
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

/**
 * The place before the event that a run begins with (`idBefore`), or `PositionNotFoundError`. A run
 * that waits for its turn has none in the store yet: it will come after all there is now.
 */
async function findBeginning(log: LiveLog, event: EventPosition): Promise<LogPosition> {
  const { contextId, principalId } = log.conversation;
  if (event.contextId !== contextId) throw new PositionNotFoundError(contextId);
  const { eventId } = event;
  // While it waited, nobody could know that another run would take it.
  const taker = log.registry.whereTo(event.runId);
  const isTaken = taker?.contextId === contextId && taker.principalId === principalId;
  const { runId } = isTaken ? taker : event;
  // Looked at before the store is searched: the run may begin meanwhile.
  const running = log.registry.find(runId, principalId);
  const now = running && (await findNow(log));
  let isFound = false;
  const found = await lookBack(
    log,
    ({ meta }) => {
      if (isFound) return true;
      isFound = meta.eventId === eventId && meta.runId === runId;
      return false;
    },
    () => hasEvent(log, { ...event, runId }),
  );
  if (isFound) return found;
  // One that was cancelled while it waited is not in the conversation.
  const { run, place } = running ?? {};
  if (now && (!run?.outcome() || place?.hasBegun() || run.steerer?.isTaken())) return now;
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

/** What came of reading a log on. */
export type LogRead = {
  readonly events: readonly StoredEvent[];
  /** The log had no more when it was read. */
  readonly isAll: boolean;
};

/**
 * Reads a conversation on from `position`, with each call what comes after the call before. Rejects
 * with `PositionNotFoundError` once the store does not know the place any more.
 */
export function readOnFrom(
  log: ConversationLog,
  position: Promise<LogPosition>,
): () => Promise<LogRead> {
  let cursor: string | undefined;
  let isPlaced = false;
  return async () => {
    if (!isPlaced) {
      const placed = await position;
      isPlaced = true;
      cursor = placed.cursor;
      if (placed.next.length > 0) return { events: placed.next, isAll: false };
    }
    if (cursor === undefined) {
      // There is no cursor before the first event: it has to be looked for.
      const beginning = await lookBack(
        log,
        () => false,
        async () => true,
      );
      cursor = beginning.cursor;
      return { events: beginning.next, isAll: beginning.next.length === 0 };
    }
    const page = await readPage(log, { after: cursor, limit: PAGE });
    if (page.reset) throw new PositionNotFoundError(log.conversation.contextId);
    cursor = page.head ?? cursor;
    return { events: page.events, isAll: page.events.length < PAGE };
  };
}

/**
 * Reads what one run has in a conversation, with each call what comes after the event the call names,
 * or all of it.
 */
export const readOfRun =
  (log: ConversationLog, runId: string): ((after: string | undefined) => Promise<LogRead>) =>
  async (after) => {
    const events = await readRun(log, runId);
    const index = events.findIndex(({ meta }) => meta.eventId === after);
    return { events: after === undefined ? events : events.slice(index + 1), isAll: true };
  };
