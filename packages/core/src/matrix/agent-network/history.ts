import type { Schema as S } from 'effect';
import { isEventDefinition } from '../context/context-fold.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import {
  type AgentNetworkStore,
  type AgentNetworkStoreKey,
  type EventPage,
  principalNamespace,
  type ReadContextOptions,
  type StoredEvent,
} from './stores/agent-network-store.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** The keys of `T` that hold methods: only an instance of something has any, plain data none. */
type MethodKeys<T> = {
  [K in keyof T]-?: unknown extends T[K]
    ? never
    : T[K] extends (...args: never) => unknown
      ? K
      : never;
}[keyof T];

/**
 * `T` once JSON has kept it. A schema's `Encoded` does not say: that of `S.Date` is a `Date`. What
 * the codec writes in a form of its own (an `Option`, a `Map`) is `unknown`: `Event.decode` reads it.
 */
type JsonOf<T> = unknown extends T
  ? unknown
  : T extends string | number | boolean | null | undefined
    ? T
    : T extends Date | URL | bigint | Uint8Array
      ? string
      : T extends ReadonlyArray<unknown>
        ? { readonly [K in keyof T]: JsonOfItem<T[K]> }
        : T extends object
          ? [MethodKeys<T>] extends [never]
            ? { readonly [K in keyof T]: JsonOf<T[K]> }
            : unknown
          : unknown;

/** An item cannot be left out as a property can: JSON has `null` for one that is undefined. */
type JsonOfItem<T> = T extends undefined ? null : JsonOf<T>;

/**
 * An event of the definition `E` as the store keeps it, which is what `history` returns: a
 * `StoredEvent` whose payload is typed in its JSON form (`string` for `S.Date`). `Event.decode(event)`
 * makes the event your agents receive of it, and checks it: one stored before its schema changed
 * may look different, and `NaN` or `Infinity` in a number field is text. A union of definitions
 * gives a union, told apart by `name`.
 */
export type StoredEventOf<E extends EventDef> =
  E extends AgentNetworkEventDef<infer Name, infer Payload>
    ? StoredEvent<Name, JsonOf<Payload['Encoded']>>
    : never;

type ReadEventsOptions<E extends EventDef> = Omit<ReadContextOptions, 'names'> & {
  /** Only events of these definitions: what `names` does, with the events typed. */
  readonly events: ReadonlyArray<E>;
};

/** What a history reads: one run of a context, in the namespace of the run's principal. */
export type HistoryScope = {
  readonly runId: string;
  readonly contextId: string;
  /** The run's principal (`meta.principalId`); absent for the anonymous namespace. */
  readonly principalId?: string;
};

/**
 * Durable event history of the current run and its context, read from the network's store on
 * demand. Transient events are never part of it. Scoped to the run's principal: another
 * principal's events under the same `contextId` are not visible. Events are as the store keeps
 * them (`StoredEvent`): read-only, their payloads encoded with their event's schema (a `Date`
 * under `S.Date` is an ISO string); decode one with its event's schema (`Event.decode(event)`)
 * when the schema transforms. Context folds decode for you. Ask with the events' definitions, and
 * the events you get are typed by them (see `StoredEventOf`). A read of an agent has what that has
 * emitted before it, and taken from its `inbox`: it waits until that is stored. It rejects with a
 * `StoreTimeoutError` when the store takes longer than the `storeTimeout` of the network.
 */
export type EventHistory = {
  /** The durable events of the current run so far, in publish order, its trigger included. */
  run(): Promise<readonly StoredEvent[]>;
  /**
   * A page of the context's durable events across its runs, oldest first: the newest `limit`
   * (all of them without one), before the `before` cursor when given. Pass the page's `cursor` as
   * `before` to read the page of older events; it is absent once the first event is reached.
   *
   * With `after` (a page's `head` or a `latest` cursor) it reads forward instead: the events
   * appended after that cursor, the oldest `limit` of them. Keep each page's `head` and read
   * `after` it next time to see only new events. `events` keeps only those of these definitions,
   * `names` only those with one of these names; cursors still page the whole context, so filtered
   * reads chain without gaps. `after` and `before` together are an error, and so are `events` and
   * `names`. A page read `after` a cursor of a history that is gone (the context was deleted or
   * expired since) has `reset: true` and starts at the current history's first event: drop
   * whatever you derived from the old pages.
   *
   * ```ts
   * const { events } = await history.context({ events: [Question, Answer], limit: 20 });
   * ```
   */
  context<E extends EventDef>(options: ReadEventsOptions<E>): Promise<EventPage<StoredEventOf<E>>>;
  context(options?: ReadContextOptions): Promise<EventPage>;
  /**
   * The context's newest durable event of a definition, or of one of several (or with one of
   * `names`), and a cursor at it: pass it as `after` to read only the events that followed.
   * `undefined` when there is none.
   *
   * ```ts
   * const checkpoint = await history.latest(Checkpoint);
   * ```
   */
  latest<E extends EventDef>(
    events: E | ReadonlyArray<E>,
  ): Promise<{ readonly event: StoredEventOf<E>; readonly cursor: string } | undefined>;
  latest(
    names: readonly string[],
  ): Promise<{ readonly event: StoredEvent; readonly cursor: string } | undefined>;
};

/** The store key of a history scope (or an event's meta): its principal's namespace and context. */
export const storeKeyOf = (scope: {
  readonly contextId: string;
  readonly principalId?: string;
}): AgentNetworkStoreKey => ({
  namespace: principalNamespace(scope.principalId),
  contextId: scope.contextId,
});

/** What `context` may be asked, before it is checked. */
type ContextRead = ReadContextOptions & { readonly events?: ReadonlyArray<EventDef> };

function assertNames(names: unknown, method: string): asserts names is readonly string[] {
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) {
    throw new Error(`${method}: names must be an array of event names, or pass the events`);
  }
}

/** The options for the store, checked: it knows names only, so definitions become theirs. */
function contextOptions(options: ContextRead | undefined): ReadContextOptions | undefined {
  assertReadContextOptions(options);
  if (options?.events === undefined) return options;
  const { events, ...others } = options;
  if (others.names !== undefined) {
    throw new Error('history.context: pass events or names, not both');
  }
  if (!Array.isArray(events) || !events.every(isEventDefinition)) {
    throw new Error('history.context: events must be an array of events (AgentNetworkEvent.of)');
  }
  return { ...others, names: events.map((event) => event.name) };
}

/** The names `latest` looks for: of one definition, of a list of them, or names as they are. */
function latestNames(events: unknown): readonly string[] {
  const names = isEventDefinition(events)
    ? [events.name]
    : Array.isArray(events)
      ? events.map((event) => (isEventDefinition(event) ? event.name : event))
      : events;
  assertNames(names, 'history.latest');
  return names;
}

function assertReadContextOptions(options: ReadContextOptions | undefined): void {
  const limit = options?.limit;
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
    throw new Error(`history.context: limit must be a positive integer, got ${String(limit)}`);
  }
  const before = options?.before;
  if (before !== undefined && typeof before !== 'string') {
    throw new Error('history.context: before must be a cursor string from an earlier page');
  }
  const after = options?.after;
  if (after !== undefined && typeof after !== 'string') {
    throw new Error('history.context: after must be a cursor string (a head or a latest cursor)');
  }
  if (after !== undefined && before !== undefined) {
    throw new Error('history.context: pass after or before, not both');
  }
  if (options?.names !== undefined) assertNames(options.names, 'history.context');
}

type ReadRun = (run: Omit<HistoryScope, 'principalId'>) => Promise<readonly StoredEvent[]>;
const readers = new WeakMap<object, ReadRun>();

/**
 * @internal The durable events of a run in any conversation of the principal whose `history` it is:
 * for one that was begun in this one. None outside a network.
 */
export const readRunBeside = async (
  history: object,
  run: Parameters<ReadRun>[0],
): Promise<readonly StoredEvent[]> => readers.get(history)?.(run) ?? [];

/** @internal The history of `scope`, read from `store`. Each read waits for `beforeRead` first. */
export function createEventHistory(
  store: AgentNetworkStore,
  scope: HistoryScope,
  beforeRead?: () => Promise<unknown>,
): EventHistory {
  const key = storeKeyOf(scope);
  const history: EventHistory = {
    run: async () => {
      await beforeRead?.();
      return store.readRun(key, scope.runId);
    },
    context: async (read?: ContextRead) => {
      const options = contextOptions(read);
      // No name matches an empty list; stores never see one.
      if (options?.names?.length === 0) return { events: [] };
      await beforeRead?.();
      return store.readContext(key, options);
    },
    latest: async (events: unknown) => {
      const names = latestNames(events);
      if (names.length === 0) return undefined;
      await beforeRead?.();
      if (store.readLatest) return store.readLatest(key, names);
      const { events: newest, head } = await store.readContext(key, { names, limit: 1 });
      const [event] = newest;
      if (event === undefined) return undefined;
      if (head === undefined) {
        throw new Error('history.latest: the store returned a non-empty page without a head');
      }
      return { event, cursor: head };
    },
  };
  readers.set(history, ({ contextId, runId }) => store.readRun({ ...key, contextId }, runId));
  return history;
}

/** @internal History of an invocation outside a network: always empty. */
export const emptyEventHistory: EventHistory = {
  run: async () => [],
  context: async (read?: ContextRead) => {
    contextOptions(read);
    return { events: [] };
  },
  latest: async (events: unknown) => {
    latestNames(events);
    return undefined;
  },
};
