import { isTagged } from '../../tagged.js';
import type { AgentNetworkStoreKey, StoredEvent } from './agent-network-store.js';

/**
 * A run as its owner writes to it: where it lives, who writes, and the epoch in which the writer got
 * it (from `open`, `claim` or `owned`). Every claim of a run raises its epoch by one, so a process
 * that lost the run still holds the old epoch and is refused. A `RunRecord` is a `RunRef` too.
 */
export type RunRef = {
  readonly key: AgentNetworkStoreKey;
  readonly runId: string;
  /** 1 when the run is opened, one more with every claim. */
  readonly epoch: number;
  /**
   * The process that has the run, or had it when it was closed. The epoch alone does not say so: when
   * a conversation is deleted, another process may open a run with the same id, in epoch 1 again.
   */
  readonly owner: string;
};

/**
 * The condition of a guarded `append`: the event is only written while the run `runId` of that
 * conversation is open and, with `epoch` and `owner`, still theirs. Without them it fits writers
 * that do not own the run, e.g. another process that hands it a message.
 */
export type RunGuard = {
  readonly runId: string;
  readonly epoch?: number;
  readonly owner?: string;
};

/** What the ledger knows about a run, open or closed. Plain JSON. */
export type RunRecord = RunRef & {
  /** False once `close` ended the run. */
  readonly open: boolean;
  /** The network the run belongs to (see `OpenRun.network`). */
  readonly network: string;
  /**
   * The run is open, but its owner's lease ran out or was released: nobody works on it until a
   * process of its network claims it. As of the moment of the answer, by the store's clock.
   */
  readonly claimable: boolean;
  /**
   * How often the run was claimed because its owner's lease had run out, i.e. how often the
   * process running it probably died. A claim after `release` (a deploy) does not count.
   */
  readonly crashes: number;
  /** The run at the top of its tree; its own id for a run without a parent. */
  readonly rootRunId: string;
  readonly parentRunId?: string;
  readonly idempotencyKey?: string;
  /** What `open` was given, unchanged. */
  readonly data: unknown;
  /** What `close` was given, unchanged; absent while the run is open or when it got none. */
  readonly result?: unknown;
};

/**
 * How a run shares its conversation with others (the runs of its network under the same key):
 *
 * - `'exclusive'`: it only starts while no other run holds a place there, else `open` answers
 *   `busy`.
 * - `'shared'`: it starts next to whatever is there. It holds a place too, so an exclusive run
 *   has to wait for it.
 * - `'none'`: it neither waits nor makes others wait. For a child run in a conversation in which
 *   one of its ancestors runs: the ancestor's place covers it.
 */
export type RunSlot = 'exclusive' | 'shared' | 'none';

export type OpenRun = {
  /** The conversation the run belongs to. */
  readonly key: AgentNetworkStoreKey;
  /** Names the run within its namespace, whatever the conversation, for as long as that is there. */
  readonly runId: string;
  /**
   * The run's first event, appended to the conversation in the same step. Left out for a run that
   * starts with a transient event, which is never stored.
   *
   * For a child run it may be an event of its `parent`, by its `meta.runId`, and belongs to that one
   * then (see `AgentNetworkStore.readRun`): so what the parent has taken over is recorded with it.
   */
  readonly start?: StoredEvent;
  /**
   * The process that runs it: an id made at its start and never used again, not a host name. A
   * restarted process with its old id would keep the runs it lost alive without running them.
   */
  readonly owner: string;
  /** How long the owner may be silent (see `heartbeat`) before its runs may be claimed. */
  readonly leaseMs: number;
  /**
   * Names the network. Networks that share a store know different agents and events, so the
   * ledger keeps them apart: a place in a conversation, an idempotency key and a claim only ever
   * concern runs of one network. A child run has its parent's.
   */
  readonly network: string;
  readonly slot: RunSlot;
  /**
   * A second `open` with the same key (in the same namespace and network) starts nothing and gets
   * the first run. The key lives as long as the run's record.
   */
  readonly idempotencyKey?: string;
  /**
   * For a child run: the run it is started from, as its owner holds it, in the same namespace (the
   * conversation may be another one). The child is only opened while the parent is still that
   * owner's, else `open` rejects with `RunFencedError`; otherwise a process that lost the parent
   * could still start work under it.
   */
  readonly parent?: RunRef;
  /**
   * Anything the runtime needs to carry the run on elsewhere: opaque JSON. When there is no `start`,
   * it has to say something that no other run has (see `RunLedger.open`).
   */
  readonly data: unknown;
};

/**
 * The answer of `open`:
 *
 * - `opened`: the run is recorded, its start event (if it has one) is in the log, the caller owns
 *   it.
 * - `duplicate`: nothing happened; `run` is the run that has the same idempotency key or, failing
 *   that, the same run id. It may be closed, and with the same run id it may be in another
 *   conversation of the namespace (see its `key`).
 * - `busy`: nothing happened; `run` holds the place in the conversation (the oldest one, when
 *   there are several).
 */
export type OpenRunResult = {
  readonly status: 'opened' | 'duplicate' | 'busy';
  readonly run: RunRecord;
};

/** A message left for the process that owns a run (see `RunLedger.send`). */
export type RunMessage = {
  /** The run it was sent to, in the epoch of the answer that carries it. */
  readonly run: RunRef;
  readonly id: string;
  readonly body: unknown;
};

/** Names a message to acknowledge; a `RunMessage` is one. */
export type RunMessageRef = Pick<RunMessage, 'run' | 'id'>;

export type CloseRun = {
  /**
   * The run-end event, appended in the same step. Leave it out only when the log already ends
   * the run.
   */
  readonly event?: StoredEvent;
  /** Kept on the record: opaque JSON. */
  readonly result?: unknown;
  /** Ids of the run's messages its owner has dealt with, acknowledged in the same step. */
  readonly acknowledge?: readonly string[];
};

/**
 * What a store keeps about runs, so several processes behave like one: a request sent twice
 * starts one run, a conversation has one run at a time wherever it runs, a message reaches a run
 * on another machine, and another process carries on when one dies. An optional member of a store
 * (`AgentNetworkStore.runs`); without it all of this holds within one process only.
 *
 * The store keeps records, notes and messages as opaque JSON and does not know what they mean.
 * What it has to guarantee:
 *
 * - **Each method is one atomic step**, also against every other call from any process: callers
 *   see it done or not done, never halfway.
 * - **One writer.** A run has one owner. After a claim, or when another process has opened a run
 *   with its id, everything the former owner writes as the run's owner is refused with `RunFencedError`: `append` (guarded), `close`, `note`, and `open`
 *   of a child run; its acknowledgements are ignored. The runtime does not notice in time that it
 *   lost a run (a paused process does not know it was paused), so the store has to.
 * - **Every call may be repeated.** A caller whose call timed out does not know whether it arrived
 *   and sends it again. Repeated with the same ids, a call does nothing twice and gets the answer
 *   the first one would have got; each method says what that means for it. The one exception is
 *   `claim`, see there.
 * - **Leases are measured with the store's clock.** The clocks of the processes differ.
 *
 * Everything is scoped by `namespace` as history is: a tenant can neither see nor block another
 * tenant's runs, whatever ids it uses. Everything here is JSON-compatible except the error class.
 */
export interface RunLedger {
  /**
   * False for a store that dies with its process: there is nobody to hand a run to, so a network
   * then sends no heartbeats and sets no timer, and a lease must not run out by time (it ends
   * with `release` only). True when other processes share the store.
   */
  readonly durable: boolean;

  /**
   * Starts a run: records it, appends its start event to the conversation and sees to the owner's
   * lease, in one step; or does nothing at all and says why (see `OpenRunResult`). At least half of
   * `leaseMs` is left of the lease then: it may stay as it is while that is so, as a store may hold
   * up all runs of a process by writing the same lease for each. Of any number
   * of simultaneous calls that exclude each other (same idempotency key, same run id, exclusive
   * runs of one conversation) exactly one gets `opened`.
   *
   * A key or id that is taken is answered `duplicate`, also when the conversation is busy.
   *
   * Repeated by the owner that opened the run (same `runId`, same start `eventId`, the run open
   * and not claimed since), it answers `opened` again. A `duplicate` would tell the caller that
   * the run is in good hands, when those hands are its own and it never got the first answer. A run
   * without a start event is known by its `data`: the same JSON, and again no start event.
   *
   * A start event whose `eventId` the conversation already has is not stored a second time (see
   * `AgentNetworkStore.append`): give the start event an id of its own.
   */
  open(run: OpenRun): Promise<OpenRunResult>;

  /**
   * The record of a run, open or closed, as long as its conversation exists. `undefined` for a
   * run the conversation does not have.
   *
   * Without `contextId` the run is found in any conversation of the namespace: a run id is taken
   * once in a namespace. This is how a run is reached that somebody knows by its id only
   * (`app.cancel`).
   */
  get(
    key: { readonly namespace: string; readonly contextId?: string },
    runId: string,
  ): Promise<RunRecord | undefined>;

  /**
   * The run that `open` would answer with as a `duplicate`, for a caller that must not open one yet:
   * the one that has the idempotency key in the network or, failing that, the one that has the run id,
   * whatever its conversation (see its `key`). `undefined` when there is neither.
   */
  find(names: {
    readonly namespace: string;
    readonly network: string;
    readonly idempotencyKey?: string;
    readonly runId?: string;
  }): Promise<RunRecord | undefined>;

  /**
   * Ends a run: appends its run-end event and closes the record in one step, so nothing is ever
   * written to a run after its end, and a run whose end is in the log is not carried on. Frees its
   * place in the conversation and drops its notes. Rejects with `RunFencedError` when the run is
   * not open for that owner, in that epoch.
   *
   * Answers with the messages that were not acknowledged, oldest first. A `send` that was
   * accepted while the run ended shows up here, always: nobody else will look at it, so its
   * sender's event would be lost.
   *
   * Repeated in the same epoch (without an event, or with the one that ended the run), it answers
   * with the same messages again. The sender of a message can ask this way too, after the run
   * ended, whether its message was taken: `close(record)`.
   *
   * Close the child runs of a run before the run itself. One that is left open stays open, and
   * `claim` and `owned` still answer with it.
   */
  close(run: RunRef, end?: CloseRun): Promise<readonly RunMessage[]>;

  /**
   * Keeps a small fact about an open run under `id`, and answers with the value that is stored:
   * the first one for an id stays, so of several attempts to do a thing once, all agree on one
   * outcome. Rejects with `RunFencedError` when the run is not open for that owner, in that epoch,
   * also when the id has a value.
   */
  note(run: RunRef, id: string, value: unknown): Promise<unknown>;

  /**
   * All notes of an open run, in no particular order. Fenced like `note`: a process that lost the
   * run must not decide anything by them.
   */
  notes(run: RunRef): Promise<ReadonlyArray<{ readonly id: string; readonly value: unknown }>>;

  /**
   * Leaves a message for whoever owns the run, now or after a claim; the owner gets it with its
   * next `heartbeat`. `true` means that it was accepted: the owner will get it, or the answer of
   * `close` has it. `false` means that the run is not open and never got it.
   *
   * `id` names the message within the run. Sent again with the same id, a message is not
   * delivered twice, and the answer stays `true` after the run ended: `false` would make the
   * sender start a new run for something the ended one has handled.
   */
  send(
    key: AgentNetworkStoreKey,
    runId: string,
    message: { readonly id: string; readonly body: unknown },
  ): Promise<boolean>;

  /**
   * The sign of life of a process, for all its runs at once: renews its lease (or starts one; a
   * renewal never shortens it), takes acknowledgements, and answers with the messages waiting for
   * its open runs, those of one run in the order they were sent.
   *
   * Messages come with every answer until they are acknowledged: an owner may die after it read
   * one, and the next owner then gets it. An acknowledgement only counts from the process that
   * owns the run in that epoch (others are ignored); otherwise a process that has lost the run
   * would delete a message whose effect is lost with it. After the run ended none counts any more:
   * what is left then is settled by the answer of `close`.
   *
   * `lapses` counts how often the lease had ended before it was renewed (here or by `open`). When
   * it is higher than in the last answer the process got, its runs may belong to someone else by
   * now: `owned` says which are left. A count rather than a flag, because an answer can get lost.
   *
   * Does not take back a lease that was given up with `release`, so a heartbeat that arrives late
   * cannot undo a handover. That counts as a lapse, too: `lapses` is at least 1 then.
   */
  heartbeat(beat: {
    readonly owner: string;
    readonly leaseMs: number;
    readonly acknowledge?: readonly RunMessageRef[];
  }): Promise<{ readonly lapses: number; readonly messages: readonly RunMessage[] }>;

  /**
   * Takes over runs of `network` whose owner's lease ran out or was released: up to `limit` trees of
   * runs, each with all its open runs at once, oldest first. They belong to `owner` from then on,
   * in a new epoch, with their notes and messages; its lease is renewed as well. Exactly one of
   * several simultaneous claims gets a tree. Runs of another network are never touched.
   *
   * Answers with the records of the open runs, a parent always before its children. Runs that were
   * closed are left out (`get` has them), so a child may come without its parent: when the parent's
   * end was stored and the child's was not, or when the parent's conversation was deleted.
   *
   * Never takes runs from `owner` itself: when its lease ran out and nobody claimed them, they are
   * still its own. May leave out runs that are being written to at this moment; ask again later.
   *
   * Not repeatable: when the answer gets lost, the runs belong to `owner` without it knowing, and
   * a second `claim` does not answer with them. `owned` does.
   */
  claim(options: {
    readonly owner: string;
    readonly leaseMs: number;
    readonly network: string;
    readonly limit: number;
  }): Promise<readonly RunRecord[]>;

  /**
   * Every open run that belongs to `owner`, a parent always before its children. For a process
   * that has to compare what it runs with what it owns: after an unanswered `open` or `claim` (it
   * may own a run it does not know of, which would stay open for as long as the process lives) and
   * after a lapse.
   */
  owned(owner: string): Promise<readonly RunRecord[]>;

  /**
   * Gives up the owner's lease for good, so others can claim its runs at once and without counting
   * it as a crash. The last thing a process says: runs it opens afterwards can be claimed at once,
   * and it claims none itself.
   */
  release(owner: string): Promise<void>;

  /**
   * Gives up the tree of runs that `run` is a part of (its root run with all that were begun under
   * it), and nothing else: the owner keeps its lease and its other runs. Others can claim the tree at
   * once, and it does not count as a crash. Until then it belongs to nobody. So it is `claimable`,
   * `owned` and `heartbeat` leave it out, and what the former owner still writes to it is refused.
   *
   * Does nothing for a run that is not open for that owner in that epoch: it may be repeated, also
   * when somebody has claimed the run since.
   *
   * Optional. With it, a process that stops gives up each run as soon as nothing of it is at work
   * there any more. Without it, all of them wait for the slowest one: then it calls `release`.
   */
  releaseRun?(run: RunRef): Promise<void>;
}

/**
 * An owner that is no process, and whose lease has ended: that of the runs which `owner`
 * has given up one by one (see `RunLedger.releaseRun`).
 */
export const nobodyAfter = (owner: string): string => `${owner}:left`;

/**
 * A write was refused because the run is not the writer's any more: another process claimed it, it
 * was closed, or its conversation was deleted. Nothing was written. Not worth a retry. Recognise it
 * by `_tag`, which also works across two copies of this package.
 */
export class RunFencedError extends Error {
  /** Discriminant for `catch` / Effect error handling. */
  readonly _tag = 'RunFencedError' as const;

  constructor(
    /** The run that was written to. */
    readonly runId: string,
  ) {
    super(
      `Run ${JSON.stringify(runId)} is not open for this writer: it was closed, claimed by ` +
        'another process, or its conversation was deleted; nothing was written',
    );
    this.name = 'RunFencedError';
  }
}

/** True for a `RunFencedError`, also for one of another copy of this package. */
export const isFencedError = (error: unknown): error is RunFencedError =>
  isTagged<RunFencedError>(error, 'RunFencedError');
