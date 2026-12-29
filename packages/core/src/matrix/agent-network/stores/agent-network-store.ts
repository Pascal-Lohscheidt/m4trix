import type { EventMeta } from '../agent-network-event.js';
import type { RunGuard, RunLedger } from './run-ledger.js';

/**
 * An event as the store keeps it: name, meta (including `runId` and `eventId`), its payload, and
 * the channels it was published to. The runtime appends a deep-frozen JSON copy: the payload
 * encoded with its event's schema (`S.encode`: a `Date` as an ISO string, an `Option` as
 * `{ _tag, value }`), so it shares no object with what agents received and survives a JSON round
 * trip unchanged. Reads (`history`, folds, resumed streams) return it in that encoded form; folds
 * decode it with the event's schema. Keep `channels`: resumed SSE streams (`Last-Event-ID`) replay
 * only the events of their own channel.
 */
export type StoredEvent<Name extends string = string, Payload = unknown> = {
  name: Name;
  meta: EventMeta;
  payload: Payload;
  /** The channels the event was published to; absent on events stored before it existed. */
  readonly channels?: ReadonlyArray<string>;
};

/**
 * Identifies one conversation's history: a `contextId` within a tenant `namespace`. Every read and
 * write is scoped by both, so a client-supplied `contextId` never reaches another tenant's events.
 *
 * Keep both parts when deriving a backend key, and encode them unambiguously (e.g.
 * `JSON.stringify([namespace, contextId])`): a plain `${namespace}:${contextId}` lets
 * `principal:a` + `b:c` collide with `principal:a:b` + `c`.
 */
export type AgentNetworkStoreKey = {
  /**
   * The tenant: `principal:<id>` for an authenticated principal, `anonymous` otherwise (see
   * `principalNamespace`). Never empty. Treat it as opaque.
   */
  readonly namespace: string;
  readonly contextId: string;
};

export type ReadContextOptions = {
  /**
   * Max events to return. Reading backward (without `after`): the newest `limit` (before
   * `before`, when given). Reading forward (with `after`): the oldest `limit` after the cursor.
   * Default: all of them.
   *
   * Fewer events than that mean that there are no more in this direction. When a page of your
   * database can end before that (DynamoDB: after 1 MB), read on until there are `limit` events.
   */
  readonly limit?: number;
  /** The `before` of an earlier page: only events appended before that page are returned. */
  readonly before?: string;
  /**
   * The `after` of a page or of `readLatest`: only events appended after the event it points at are
   * returned, oldest first, so `limit` pages forward. Cannot be combined with `before`.
   */
  readonly after?: string;
  /**
   * Only events with one of these names. Cursors stay positions in the whole context, so a
   * filtered page's `before` and `after` page on consistently, also when events with other names
   * are appended in between. `history` never passes an empty list.
   */
  readonly names?: readonly string[];
};

/**
 * A page of a context's events, oldest first. Cursors are opaque positions in the context's log:
 * they stay valid while newer events are appended.
 */
export type EventPage<TEvent = StoredEvent> = {
  readonly events: readonly TEvent[];
  /**
   * A cursor at the page's oldest event: pass it as `before` to read the page of older events. Absent once no older events (with one
   * of `names`, when given) remain, and on pages read with `after`.
   */
  readonly before?: string;
  /**
   * A cursor at the page's newest event: pass it as `after` to read only the events appended
   * after this page. Present whenever the page is non-empty.
   */
  readonly after?: string;
  /**
   * Set on a page read with an `after` cursor that does not belong to the context's current
   * history: the context was deleted, expired or evicted since the cursor was handed out (and
   * may have started over), or the store does not recognise the cursor at all (another store's,
   * e.g. in a migrated history). The page then holds the current history from its start, as if
   * read without `after`. Anything derived from pages before the cursor is stale; folds rebuild.
   */
  readonly reset?: true;
};

/**
 * Durable event history of a network, read by agents through `ctx.history`. Implement it to keep
 * history in Redis, Postgres, etc., and pass it as `AgentNetwork.setup(cb, { store })`; check an
 * implementation with `runStoreContract` from `@m4trix/core/testing`.
 *
 * The runtime appends each durable event before delivering it, and waits for one append of a run
 * before the next one, but not longer than the `storeTimeout` of the network: after that the same
 * event or the next one may come while the first append is still in flight. Appends to different
 * runs or contexts may run concurrently.
 *
 * What the runtime relies on:
 * - Events are JSON-compatible (see `StoredEvent`): store them as JSON and return them unchanged,
 *   `channels` included, without turning values into others (e.g. reviving date strings).
 * - Positions only grow: an appended event becomes visible after every cursor already handed out,
 *   never before one (a store that numbers events before its transaction commits must not let a
 *   lower number commit after a higher one was read). Folds read only the events after their
 *   cursor, so an event that lands before it is never folded.
 * - Cursors are persisted (fold checkpoints keep the cursor of the read they were computed from):
 *   keep their format stable across versions and restarts of the store; a cursor the store does
 *   not recognise reads as a `reset` page (see `readContext`).
 */
export interface AgentNetworkStore {
  /**
   * Appends `event` to the context's log (its run is `event.meta.runId`). Resolve only once the
   * event is durable; reject on failure (the runtime retries, then fails the run).
   *
   * **Once per `eventId`.** An event whose `meta.eventId` the context already has is stored:
   * resolve without storing it again; it keeps its first place. A write can arrive although the
   * caller saw it fail (a timeout, a lost connection), and the retry must not double the event.
   * The same id in another context, or in another namespace, is another event.
   *
   * With `guard` (only passed to a store with `runs`) the event is written only while that run of
   * the context is open, and in that epoch when the guard has one; otherwise reject with
   * `RunFencedError` and write nothing. Decide it in the same atomic step as the write: once a
   * `claim` or `close` has succeeded, no guarded write of before may still get through. An event
   * the context already has is stored whatever the guard says: resolve, so the retry of a write
   * that did arrive does not look like a lost run.
   */
  append(key: AgentNetworkStoreKey, event: StoredEvent, guard?: RunGuard): Promise<void>;
  /** Every event of one run of the context, in append order; empty when there are none. */
  readRun(key: AgentNetworkStoreKey, runId: string): Promise<readonly StoredEvent[]>;
  /**
   * The context's events across its runs, in append order: the newest `limit` (before the
   * `before` cursor, when given), or the oldest `limit` after the `after` cursor; only those with
   * one of `names`, when given. A cursor stays valid while newer events are appended. Reject when
   * both `after` and `before` are given.
   *
   * An `after` cursor of a history that is gone (deleted, expired, evicted, also when the context
   * has started over since) must not be read as a position in the current one: return the
   * current history from its start with `reset: true` (see `EventPage.reset`). The same for an
   * `after` cursor the store does not recognise: a reset page, not an error. Folds rely on it to
   * never add new events onto state derived from a deleted history, and to stay readable when a
   * stored checkpoint carries a foreign cursor.
   *
   * Cursors are persisted (fold checkpoints keep the cursor of the read they were computed
   * from), so keep their format stable across versions of the store, and keep each event's
   * `channels`: they decide which streams an event is replayed to. An event appended while a
   * cursor is out must show up after it, never before it.
   */
  readContext(key: AgentNetworkStoreKey, options?: ReadContextOptions): Promise<EventPage>;
  /**
   * Optional, for stores that can look it up cheaply (e.g. an index on the event name): the
   * context's newest event with one of `names`, and a cursor at it (`after`, for the option of that name); `undefined`
   * when there is none. Without it, `history.latest` reads `readContext({ names, limit: 1 })`.
   */
  readLatest?(
    key: AgentNetworkStoreKey,
    names: readonly string[],
  ): Promise<{ readonly event: StoredEvent; readonly after: string } | undefined>;
  /**
   * Optional, for a store that several processes share: where each of these conversations ends, in
   * the order in which they are asked for. That is a cursor at its newest event, in the same words as
   * the `after` of a page that ends there; `undefined` for a conversation without events.
   *
   * Answer with one query to your database. A process that has open chats asks this once a second,
   * for all of them (up to 1,000 at a time), and reads only those that have something new. Without
   * it, it reads each of them once a second.
   */
  readEnds?(keys: readonly AgentNetworkStoreKey[]): Promise<ReadonlyArray<string | undefined>>;
  /**
   * Deletes the context's events (in that namespace only), e.g. when a user clears a chat, and
   * those of the conversations that belong to it: all whose id begins with
   * `childContextPrefix(contextId)`. These are of its child runs, such as those of sub-agents. With
   * `runs` also the records of all these runs, open ones included, with their notes and messages:
   * such a run is refused at its next write, so it cannot bring a deleted conversation back, and
   * its idempotency keys are free again. Child runs with a `contextId` of their own stay.
   */
  deleteContext?(key: AgentNetworkStoreKey): Promise<void>;
  /**
   * Optional: rejects when the store cannot work the way it is and only somebody can change that,
   * e.g. because its tables are missing. `network.start()` asks this first and rejects with the same
   * error, so a deploy fails instead of the first run. Resolve while the database cannot be reached:
   * it may be back when a run needs it.
   */
  check?(): Promise<void>;
  /**
   * Optional: the record of runs, by which several processes on one store behave like one (see
   * `RunLedger`). With it the first and the last event of a run come with `runs.open` and
   * `runs.close`, those in between with `append`: who wraps a store to see or change every write has
   * to wrap all three, or leave out `runs`. Without it a network knows the runs of its own process
   * only: two processes may answer in one conversation at once, and `app.stop()` cancels its runs.
   */
  readonly runs?: RunLedger;
}

/** Namespace of requests without a principal (no `auth`, or `auth` returned none). */
export const ANONYMOUS_NAMESPACE = 'anonymous';

/**
 * The store namespace of a principal id: `principal:<id>`. Without an id, as `principalNamespace()`,
 * it is that of anonymous runs. The prefix keeps a principal whose id is `anonymous` out of there.
 */
export const principalNamespace = (principalId?: string): string =>
  principalId === undefined ? ANONYMOUS_NAMESPACE : `principal:${principalId}`;
