import type { Clock } from 'effect';
import type * as Duration from 'effect/Duration';
import { toMillis } from '../../duration.js';
import { childContextPrefix, isChildContext } from '../child-context.js';
import { isRunEndEnvelope } from '../run-lifecycle.js';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  EventPage,
  ReadContextOptions,
  StoredEvent,
} from './agent-network-store.js';
import { createInMemoryRunLedger } from './inmemory-run-ledger.js';

/** Default `ttl` of the in-memory store: a context is dropped 30 minutes after its last event. */
export const DEFAULT_IN_MEMORY_STORE_TTL = '30 minutes';

/** Default `maxContexts` of the in-memory store. */
export const DEFAULT_IN_MEMORY_STORE_MAX_CONTEXTS = 1_000;

export type InMemoryNetworkStoreOptions = {
  /**
   * How long a context is kept after its last event; reads do not extend it. Default
   * `'30 minutes'`; `Infinity` keeps contexts until they are evicted.
   */
  ttl?: Duration.Input;
  /**
   * Max contexts kept (the same `contextId` in two namespaces counts twice). A new context over
   * the cap evicts the least recently used one (read or written): first those of child runs that
   * are over, then chats, and those of child runs that go on last. Default 1000; `Infinity` for no
   * cap.
   */
  maxContexts?: number;
  /**
   * What `store.runs.durable` says. Default false: the store ends with its process, so there is
   * nobody to take over a run, and networks set no timers. `true` makes networks that share this
   * object treat it like a database: for tests of several processes within one.
   */
  durable?: boolean;
  /** Time source for `ttl` and leases, e.g. a test clock. Defaults to the system clock. */
  clock?: Pick<Clock.Clock, 'currentTimeMillisUnsafe'>;
};

/** One context's events. `generation` tells a recreated context apart from a deleted one. */
type ContextLog = {
  readonly id: string;
  readonly key: AgentNetworkStoreKey;
  readonly generation: number;
  readonly events: StoredEvent[];
  readonly eventIds: Set<string>;
  lastEventAt: number;
};

const keyOf = (key: AgentNetworkStoreKey): string => JSON.stringify([key.namespace, key.contextId]);

/** Whether the last thing that happened in a context is that a run ended. */
const hasEnded = ({ events }: ContextLog): boolean => {
  const last = events[events.length - 1];
  return last !== undefined && isRunEndEnvelope(last);
};

const systemClock = { currentTimeMillisUnsafe: (): number => Date.now() };

function resolveTtlMillis(ttl: Duration.Input): number {
  const millis = toMillis(ttl);
  if (!(millis > 0)) {
    throw new Error(
      `createInMemoryNetworkStore: ttl must be a positive duration or Infinity, got ${String(ttl)}`,
    );
  }
  return millis;
}

function assertMaxContexts(maxContexts: number): void {
  if (
    !(
      maxContexts === Number.POSITIVE_INFINITY ||
      (Number.isInteger(maxContexts) && maxContexts > 0)
    )
  ) {
    throw new Error(
      `createInMemoryNetworkStore: maxContexts must be a positive integer or Infinity, got ${maxContexts}`,
    );
  }
}

/**
 * In-memory `AgentNetworkStore`, the default of every network. History lives in the process: it
 * is lost on restart and not shared between instances. Bounded by `ttl` and `maxContexts`;
 * expired contexts are dropped lazily (when read, or when another context is written), so it runs
 * no timers. A context in which a run is open (see `AgentNetworkStore.runs`) is neither expired
 * nor evicted, also over `maxContexts`: its log and its record are what the run goes on with.
 */
export const createInMemoryNetworkStore = (
  options: InMemoryNetworkStoreOptions = {},
): AgentNetworkStore => {
  const ttlMillis = resolveTtlMillis(options.ttl ?? DEFAULT_IN_MEMORY_STORE_TTL);
  const maxContexts = options.maxContexts ?? DEFAULT_IN_MEMORY_STORE_MAX_CONTEXTS;
  assertMaxContexts(maxContexts);
  const clock = options.clock ?? systemClock;

  // Every live context is in one of the first two, least recently used first, and in `byLastEvent`,
  // oldest last event first: so eviction and expiry each look at the front only.
  const chats = new Map<string, ContextLog>();
  const children = new Map<string, ContextLog>();
  const byLastEvent = new Map<string, ContextLog>();
  const byUse = ({ contextId }: AgentNetworkStoreKey): Map<string, ContextLog> =>
    isChildContext(contextId) ? children : chats;
  let generations = 0;

  const drop = (log: ContextLog): void => {
    byUse(log.key).delete(log.id);
    byLastEvent.delete(log.id);
    ledger.forget(log.key);
  };

  const isExpired = (log: ContextLog, now: number): boolean =>
    now - log.lastEventAt >= ttlMillis && !ledger.isBusy(log.key);

  /** The live log of `key`, marked as just used; expired logs are dropped on the way. */
  const use = (key: AgentNetworkStoreKey, now: number): ContextLog | undefined => {
    const id = keyOf(key);
    const logs = byUse(key);
    const log = logs.get(id);
    if (!log) return undefined;
    if (isExpired(log, now)) {
      drop(log);
      return undefined;
    }
    logs.delete(id);
    logs.set(id, log);
    return log;
  };

  const dropExpired = (now: number): void => {
    for (const log of byLastEvent.values()) {
      if (now - log.lastEventAt < ttlMillis) return;
      if (isExpired(log, now)) drop(log);
    }
  };

  /**
   * The contexts in the order in which they have to go. Those of child runs go first once these are
   * over, as their results are in the conversation that began them. Until then they are all that
   * the agents in them know, so they go last.
   */
  function* leastWanted(): Iterable<ContextLog> {
    for (const log of children.values()) if (hasEnded(log)) yield log;
    yield* chats.values();
    yield* children.values();
  }

  /** Drops what is over the cap, but not `added` or a busy one. */
  const evict = (added: ContextLog): void => {
    for (const log of leastWanted()) {
      if (chats.size + children.size <= maxContexts) return;
      if (log !== added && !ledger.isBusy(log.key)) drop(log);
    }
  };

  /**
   * The position a cursor stands for: `generation:n` is the point after the log's first `n`
   * events. `undefined` for a cursor of a dropped log (deleted, expired or evicted), and for one
   * this store did not hand out (another store's, e.g. in a migrated history): neither is a
   * position in this log.
   */
  const cursorPosition = (log: ContextLog, cursor: string): number | undefined => {
    const match = /^(\d+):(\d+)$/.exec(cursor);
    if (!match || Number(match[1]) !== log.generation) return undefined;
    return Math.min(Number(match[2]), log.events.length);
  };

  /** A page of the events at `positions`, with the cursor to older events when `more` remain. */
  const pageOf = (log: ContextLog, positions: readonly number[], more: boolean): EventPage => {
    const oldest = positions[0];
    const newest = positions[positions.length - 1];
    return {
      events: positions.map((position) => log.events[position] as StoredEvent),
      ...(more && { cursor: `${log.generation}:${oldest}` }),
      ...(newest !== undefined && { head: `${log.generation}:${newest + 1}` }),
    };
  };

  /**
   * The positions of the next `limit` events with one of `names` (any without), from `start` on: `step`
   * is 1 for newer ones and -1 for older ones. It looks at no more events than it has to: who follows
   * a conversation reads its end again and again.
   */
  const find = (
    { events }: ContextLog,
    start: number,
    step: 1 | -1,
    { names, limit }: Pick<ReadContextOptions, 'names'> & { readonly limit: number },
  ): number[] => {
    const found: number[] = [];
    for (let position = start; found.length < limit; position += step) {
      const event = events[position];
      if (!event) break;
      if (names === undefined || names.includes(event.name)) found.push(position);
    }
    return found;
  };

  const hasEvent = (key: AgentNetworkStoreKey, eventId: string | undefined): boolean =>
    eventId !== undefined && (byUse(key).get(keyOf(key))?.eventIds.has(eventId) ?? false);

  /** Appends `event` unless it is stored; without one, only restarts the context's ttl. */
  const write = (key: AgentNetworkStoreKey, event: StoredEvent | undefined): void => {
    const now = clock.currentTimeMillisUnsafe();
    dropExpired(now);
    let log = use(key, now);
    if (!log) {
      const { namespace, contextId } = key;
      log = {
        id: keyOf(key),
        key: { namespace, contextId },
        generation: generations++,
        events: [],
        eventIds: new Set(),
        lastEventAt: now,
      };
      byUse(key).set(log.id, log);
      evict(log);
    }
    if (event && !hasEvent(key, event.meta.eventId)) {
      log.events.push(event);
      if (event.meta.eventId !== undefined) log.eventIds.add(event.meta.eventId);
    }
    log.lastEventAt = now;
    byLastEvent.delete(log.id);
    byLastEvent.set(log.id, log);
  };

  const ledger = createInMemoryRunLedger({
    durable: options.durable ?? false,
    now: () => clock.currentTimeMillisUnsafe(),
    sweep: () => dropExpired(clock.currentTimeMillisUnsafe()),
    append: write,
    has: hasEvent,
  });

  return {
    runs: ledger.runs,

    append: async (key, event, guard) => {
      if (guard) {
        dropExpired(clock.currentTimeMillisUnsafe());
        if (!hasEvent(key, event.meta.eventId)) ledger.check(key, guard);
      }
      write(key, event);
    },

    readRun: async (key, runId) =>
      (use(key, clock.currentTimeMillisUnsafe())?.events ?? []).filter(
        (event) => event.meta.runId === runId,
      ),

    readContext: async (key, options: ReadContextOptions = {}): Promise<EventPage> => {
      const { names, limit = Number.POSITIVE_INFINITY, before, after } = options;
      if (after !== undefined && before !== undefined) {
        throw new Error('InMemoryNetworkStore: readContext takes after or before, not both');
      }
      const log = use(key, clock.currentTimeMillisUnsafe());
      // Every cursor was handed out by a log, so `after` without one is a dropped log's.
      if (!log) return after === undefined ? { events: [] } : { events: [], reset: true };
      if (after !== undefined) {
        // A cursor of a dropped log: the new log is read from its start, flagged as a reset.
        const start = cursorPosition(log, after);
        const page = pageOf(log, find(log, start ?? 0, 1, { names, limit }), false);
        return start === undefined ? { ...page, reset: true } : page;
      }
      const end = before === undefined ? log.events.length : cursorPosition(log, before);
      if (end === undefined) return { events: [] };
      // One more tells whether there are more.
      const older = find(log, end - 1, -1, { names, limit: limit + 1 });
      return pageOf(log, older.slice(0, limit).reverse(), older.length > limit);
    },

    readLatest: async (key, names) => {
      const log = use(key, clock.currentTimeMillisUnsafe());
      if (!log) return undefined;
      const [position] = find(log, log.events.length - 1, -1, { names, limit: 1 });
      if (position === undefined) return undefined;
      const event = log.events[position] as StoredEvent;
      return { event, cursor: `${log.generation}:${position + 1}` };
    },

    deleteContext: async (key) => {
      const log = byUse(key).get(keyOf(key));
      if (log) drop(log);
      const prefix = childContextPrefix(key.contextId);
      for (const child of [...children.values()]) {
        const { namespace, contextId } = child.key;
        if (namespace === key.namespace && contextId.startsWith(prefix)) drop(child);
      }
    },
  };
};
