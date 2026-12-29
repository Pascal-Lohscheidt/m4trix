import type { Clock } from 'effect';
import type * as Duration from 'effect/Duration';
import { toMillis } from '../../duration.js';
import { childContextPrefix, isChildContext } from '../child-context.js';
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
   * the cap evicts one of the namespace that has the most of them, so that a user who begins ever
   * new ones loses their own. Of these it is the least recently used one (read or written): first
   * those of child runs, then chats, never one in which a run is going on. Default 1000; `Infinity`
   * for no cap.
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
  /** Whether a run is open in it. */
  isBusy: boolean;
};

/** The contexts of one namespace. */
type Tenant = {
  readonly namespace: string;
  /** How many it has, those included that may not go. */
  size: number;
  /** Those that may go, least recently used first. */
  readonly chats: Map<string, ContextLog>;
  readonly children: Map<string, ContextLog>;
  /** The `size` under which it is in `bySize`, if one of them may go. */
  rankedAs?: number;
};

const keyOf = (key: AgentNetworkStoreKey): string => JSON.stringify([key.namespace, key.contextId]);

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
 * In-memory `AgentNetworkStore`, the default of every network. It is for one process and for trying
 * things out, not for many users: they share its room. History lives in the process: it is lost on
 * restart and not shared between instances. Bounded by `ttl` and `maxContexts`, but not in bytes;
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

  const logs = new Map<string, ContextLog>();
  // Those that may go: each is in one of the maps of its tenant, and in `byLastEvent`, oldest last
  // event first. So eviction and expiry look at the front only, however many there are that may not
  // go.
  const byLastEvent = new Map<string, ContextLog>();
  const tenants = new Map<string, Tenant>();
  /** The tenants that have one that may go, by their `size`; who was away for longest first. */
  const bySize = new Map<number, Set<Tenant>>();
  let generations = 0;

  const tenantOf = ({ namespace }: AgentNetworkStoreKey): Tenant => {
    let tenant = tenants.get(namespace);
    if (!tenant) {
      tenant = { namespace, size: 0, chats: new Map(), children: new Map() };
      tenants.set(namespace, tenant);
    }
    return tenant;
  };
  const byUse = (tenant: Tenant, { contextId }: AgentNetworkStoreKey): Map<string, ContextLog> =>
    isChildContext(contextId) ? tenant.children : tenant.chats;

  /** Puts `tenant` where it belongs in `bySize`, at the end. */
  const rank = (tenant: Tenant): void => {
    const { size, chats, children, rankedAs } = tenant;
    if (rankedAs !== undefined) {
      const among = bySize.get(rankedAs) as Set<Tenant>;
      among.delete(tenant);
      if (among.size === 0) bySize.delete(rankedAs);
    }
    tenant.rankedAs = chats.size + children.size > 0 ? size : undefined;
    if (tenant.rankedAs === undefined) return;
    const among = bySize.get(size);
    if (among) among.add(tenant);
    else bySize.set(size, new Set([tenant]));
  };

  /** Puts `log` at the end of those that may go, if it may. */
  const moveToEnd = (among: Map<string, ContextLog>, log: ContextLog): void => {
    among.delete(log.id);
    if (!log.isBusy) among.set(log.id, log);
  };

  /** Marks `log` as just used. */
  const touch = (log: ContextLog): void => {
    const tenant = tenantOf(log.key);
    moveToEnd(byUse(tenant, log.key), log);
    rank(tenant);
  };

  const drop = (log: ContextLog): void => {
    // First, as it may go once its runs have.
    ledger.forget(log.key);
    logs.delete(log.id);
    byLastEvent.delete(log.id);
    const tenant = tenantOf(log.key);
    byUse(tenant, log.key).delete(log.id);
    tenant.size -= 1;
    rank(tenant);
    if (tenant.size === 0) tenants.delete(tenant.namespace);
  };

  const isExpired = (log: ContextLog, now: number): boolean =>
    !log.isBusy && now - log.lastEventAt >= ttlMillis;

  /** The live log of `key`, marked as just used; expired logs are dropped on the way. */
  const use = (key: AgentNetworkStoreKey, now: number): ContextLog | undefined => {
    const log = logs.get(keyOf(key));
    if (!log) return undefined;
    if (isExpired(log, now)) {
      drop(log);
      return undefined;
    }
    touch(log);
    return log;
  };

  const dropExpired = (now: number): void => {
    for (const log of byLastEvent.values()) {
      if (!isExpired(log, now)) return;
      drop(log);
    }
  };

  /**
   * The context that has to go next, of the tenant that has the most: first those of child runs,
   * whose results are in the conversation that began them.
   */
  const leastWanted = (): ContextLog | undefined => {
    // There are few sizes, however many tenants: 1000 contexts make 44 different ones at most.
    const [tenant] = bySize.get(Math.max(...bySize.keys())) ?? [];
    const [log] = (tenant?.children.size ? tenant.children : tenant?.chats)?.values() ?? [];
    return log;
  };

  /** Drops what is over the cap, as far as it may go. */
  const evict = (): void => {
    while (logs.size > maxContexts) {
      const log = leastWanted();
      if (!log) return;
      drop(log);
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
    eventId !== undefined && (logs.get(keyOf(key))?.eventIds.has(eventId) ?? false);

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
        isBusy: false,
      };
      logs.set(log.id, log);
      const tenant = tenantOf(key);
      tenant.size += 1;
      rank(tenant);
      // Before it is one of those that may go.
      evict();
      touch(log);
    }
    if (event && !hasEvent(key, event.meta.eventId)) {
      log.events.push(event);
      if (event.meta.eventId !== undefined) log.eventIds.add(event.meta.eventId);
    }
    log.lastEventAt = now;
    moveToEnd(byLastEvent, log);
  };

  const ledger = createInMemoryRunLedger({
    durable: options.durable ?? false,
    now: () => clock.currentTimeMillisUnsafe(),
    sweep: () => dropExpired(clock.currentTimeMillisUnsafe()),
    append: write,
    has: hasEvent,
    setBusy: (key, isBusy) => {
      const log = logs.get(keyOf(key)) as ContextLog;
      log.isBusy = isBusy;
      touch(log);
      moveToEnd(byLastEvent, log);
    },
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

    readEnds: async (keys) => {
      const now = clock.currentTimeMillisUnsafe();
      return keys.map((key) => {
        const log = use(key, now);
        return log && log.events.length > 0 ? `${log.generation}:${log.events.length}` : undefined;
      });
    },

    deleteContext: async (key) => {
      const log = logs.get(keyOf(key));
      if (log) drop(log);
      const prefix = childContextPrefix(key.contextId);
      for (const child of logs.values()) {
        const { namespace, contextId } = child.key;
        if (namespace === key.namespace && contextId.startsWith(prefix)) drop(child);
      }
    },
  };
};
