import { childContextPrefix } from './child-context.js';
import { type ConversationReaders, createConversationReaders } from './conversation-readers.js';
import type { RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import type { TrackedRun } from './plane-internals.js';
import type { RunPlace } from './run-places.js';

/** A run going on in this process, and the plane it goes on. */
export type RunningRun = {
  readonly plane: EventPlane;
  readonly meta: RunMeta;
  /** The run's principal; `undefined` for an anonymous run. */
  readonly principalId: string | undefined;
  readonly run: TrackedRun;
  /** True for a run begun in another one, which ends it. */
  readonly isChild: boolean;
  /** The run that such a one was begun in. */
  readonly parent?: RunMeta;
  /** The one that a detached run was begun in, which may be over for long. */
  readonly detachedFrom?: RunMeta;
  /** Its place in the conversation; `undefined` on a plane whose agents nobody started. */
  readonly place?: RunPlace | undefined;
  /** What the ledger knows of its `idempotencyKey` (see `ledgerKeyOf`). */
  readonly idempotencyKey?: string | undefined;
};

/** A conversation of a principal; without one, of anonymous runs. */
export type Conversation = { readonly contextId: string; readonly principalId?: string };

/**
 * The runs of one network going on in this process, on whichever of its planes (an app's, an
 * exposed request's), those that wait for their place included. It is how a call that only knows a
 * run id finds the run: a stop request, the reply to an `ask`, an event published into a run, a
 * client that comes back.
 */
export type RunRegistry = {
  /** Adds a run (its plane does, once it has an owner); call what it returns when the run is over. */
  readonly add: (run: RunningRun) => () => void;
  /**
   * The run `runId` of `principalId`, also when it is just ending (it has an outcome, but its
   * run-end event is not stored yet).
   */
  readonly find: (runId: string, principalId: string | undefined) => RunningRun | undefined;
  /**
   * The run of `principalId` that was started with the `idempotencyKey`. None that was over before
   * the store had it, as far as this process knows: it is as if it had not been started.
   */
  readonly startedWith: (
    idempotencyKey: string,
    principalId: string | undefined,
  ) => RunningRun | undefined;
  /** The runs on `plane`, those just ending included. */
  readonly on: (plane: EventPlane) => readonly RunningRun[];
  /**
   * The runs begun in `parent` that go on; for a conversation, in any of its runs, and the detached
   * ones that belong to it.
   */
  readonly begunIn: (parent: Conversation & { readonly runId?: string }) => readonly RunningRun[];
  /**
   * Calls `onRun` with each run of the conversation that goes on, and with each that begins, before
   * anything of it is published. What `onRun` returns is called when that run is over. Call what
   * `watch` returns, once, to stop: it calls the ones left.
   */
  readonly watch: (
    conversation: Conversation,
    onRun: (running: RunningRun) => () => void,
  ) => () => void;
  /** Who reads what goes on in the conversations of the network, for a client. */
  readonly readers: ConversationReaders;
  /** How many watch a conversation. */
  readonly watchers: () => number;
  /** All of them, those just ending included. */
  readonly all: () => Iterable<RunningRun>;
  /** True for the id of one of them, whoever it belongs to: no other run gets it. */
  readonly has: (runId: string) => boolean;
  /**
   * The run `runId` was to begin with an event that `taker` has taken instead: who only knows that
   * id finds the event with `whereTo`. Of the newest ones only.
   */
  readonly steered: (runId: string, taker: Pick<RunningRun, 'meta' | 'principalId'>) => void;
  readonly whereTo: (runId: string) => (Conversation & { readonly runId: string }) | undefined;
  /** How many runs are in it, those just ending included. */
  readonly size: () => number;
};

/**
 * Whether the run began here. One that only waits here may have begun in another process by now, when
 * that has its event as well (see `RunPlace.isShared`): it is known to it a moment later.
 */
export const hasBegunHere = ({ place }: RunningRun): boolean => !place || place.hasBegun() === true;

/** Who watches a conversation, and what to call when a run it was told of is over. */
type Watcher = {
  readonly join: (running: RunningRun) => void;
  readonly leave: (running: RunningRun) => void;
};

const keyOf = ({ contextId, principalId }: Conversation): string =>
  JSON.stringify([contextId, principalId]);

/** How many ids of events that steered are remembered: enough for who lost its connection. */
const STEERED_REMEMBERED = 1_000;

export function createRunRegistry(): RunRegistry {
  const runs = new Map<string, RunningRun>();
  const steered = new Map<string, Conversation & { readonly runId: string }>();
  const watching = new Map<string, Set<Watcher>>();
  const watchersOf = ({ meta: { contextId }, principalId }: RunningRun): Iterable<Watcher> => [
    ...(watching.get(keyOf({ contextId, principalId })) ?? []),
  ];
  return {
    add: (running) => {
      const { runId } = running.meta;
      runs.set(runId, running);
      for (const { join } of watchersOf(running)) join(running);
      return () => {
        if (runs.get(runId) !== running) return;
        runs.delete(runId);
        for (const { leave } of watchersOf(running)) leave(running);
      };
    },
    find: (runId, principalId) => {
      const running = runs.get(runId);
      return running?.principalId === principalId ? running : undefined;
    },
    startedWith: (idempotencyKey, principalId) =>
      [...runs.values()].find(
        (running) =>
          running.idempotencyKey === idempotencyKey &&
          running.principalId === principalId &&
          (!running.run.outcome() || hasBegunHere(running)),
      ),
    on: (plane) => [...runs.values()].filter((run) => run.plane === plane),
    begunIn: ({ contextId, principalId, runId }) =>
      [...runs.values()].filter(({ parent, detachedFrom, ...running }) => {
        if (running.principalId !== principalId) return false;
        if (runId !== undefined) return parent?.contextId === contextId && parent.runId === runId;
        // Where such a one was begun may be over, as may the run in which that was.
        const from = parent?.contextId ?? detachedFrom?.contextId;
        return (
          from === contextId || detachedFrom?.contextId.startsWith(childContextPrefix(contextId))
        );
      }),
    watch: (conversation, onRun) => {
      const key = keyOf(conversation);
      const leaving = new Map<RunningRun, () => void>();
      const watcher: Watcher = {
        join: (running) => leaving.set(running, onRun(running)),
        leave: (running) => {
          leaving.get(running)?.();
          leaving.delete(running);
        },
      };
      const watchers = watching.get(key) ?? new Set();
      watching.set(key, watchers.add(watcher));
      const { contextId, principalId } = conversation;
      for (const running of [...runs.values()]) {
        const isInIt = running.meta.contextId === contextId && running.principalId === principalId;
        if (isInIt) watcher.join(running);
      }
      return () => {
        watchers.delete(watcher);
        if (watchers.size === 0 && watching.get(key) === watchers) watching.delete(key);
        for (const running of [...leaving.keys()]) watcher.leave(running);
      };
    },
    readers: createConversationReaders(),
    watchers: () => [...watching.values()].reduce((sum, { size }) => sum + size, 0),
    all: () => runs.values(),
    has: (runId) => runs.has(runId),
    steered: (runId, { meta, principalId }) => {
      steered.set(runId, { ...meta, ...(principalId !== undefined && { principalId }) });
      if (steered.size <= STEERED_REMEMBERED) return;
      const [oldest] = steered.keys();
      if (oldest !== undefined) steered.delete(oldest);
    },
    whereTo: (runId) => steered.get(runId),
    size: () => runs.size,
  };
}
