import type { AgentNetworkStoreKey, StoredEvent } from './agent-network-store.js';
import {
  RunFencedError,
  type RunGuard,
  type RunLedger,
  type RunMessage,
  type RunRecord,
  type RunRef,
} from './run-ledger.js';

/** What the ledger needs of the in-memory store it belongs to. */
export type InMemoryLedgerHost = {
  readonly durable: boolean;
  /** The store's clock, in epoch milliseconds. */
  readonly now: () => number;
  /** Drops the conversations that have expired, so nothing answers for them any more. */
  readonly sweep: () => void;
  /** Appends `event` (once per `eventId`); without one it only restarts the conversation's ttl. */
  readonly append: (key: AgentNetworkStoreKey, event: StoredEvent | undefined) => void;
  /** Whether the conversation has an event with this id. */
  readonly has: (key: AgentNetworkStoreKey, eventId: string | undefined) => boolean;
};

export type InMemoryRunLedger = {
  readonly runs: RunLedger;
  /** Throws `RunFencedError` unless the run of `guard` is open in `key` (in its epoch). */
  readonly check: (key: AgentNetworkStoreKey, guard: RunGuard) => void;
  /** Whether a run is open in the conversation. */
  readonly isBusy: (key: AgentNetworkStoreKey) => boolean;
  /** Drops the records of the conversation. */
  readonly forget: (key: AgentNetworkStoreKey) => void;
};

/**
 * A root run and its descendants, which always belong to one owner. Owner and epoch are kept once
 * for all of them, so a claim takes them over in one step.
 */
type Tree = {
  readonly group: string;
  owner: string;
  epoch: number;
  crashes: number;
  /** Its open runs, in the order they were opened. */
  readonly open: Set<Run>;
};

/** Opaque JSON is kept as text: what was handed in or out can change without changing the store. */
type Json = string;

type Run = {
  readonly key: AgentNetworkStoreKey;
  readonly runId: string;
  readonly group: string;
  readonly tree: Tree;
  /** What the tree had been through before this run was opened: not the run's own claims. */
  readonly before: { readonly epoch: number; readonly crashes: number };
  readonly parentRunId: string | undefined;
  readonly rootRunId: string;
  readonly idempotencyKey: string | undefined;
  readonly holdsPlace: boolean;
  readonly startEventId: string | undefined;
  readonly data: Json;
  readonly notes: Map<string, Json>;
  /** Kept after `close`: a repeated `close` or `send` gets the same answer. */
  readonly messages: Map<string, { readonly body: Json; acknowledged: boolean }>;
  /** Set by `close`: what the tree said then, and the result. */
  closed: (Pick<RunRecord, 'epoch' | 'crashes' | 'owner'> & { result?: Json }) | undefined;
};

type Lease = { until: number; released: boolean; lapses: number };

const toJson = (value: unknown): Json => JSON.stringify(value) ?? 'null';
const idOf = (...parts: readonly string[]): string => JSON.stringify(parts);

/**
 * The `RunLedger` of the in-memory store. Nothing here awaits, so each method is one step for every
 * other caller. Runs live and go with their conversation (`forget`).
 */
export function createInMemoryRunLedger(host: InMemoryLedgerHost): InMemoryRunLedger {
  const { durable, now } = host;
  const byRunId = new Map<string, Run>();
  const byIdempotencyKey = new Map<string, Run>();
  const byConversation = new Map<string, Set<Run>>();
  /** The trees with an open run, oldest first. */
  const trees = new Set<Tree>();
  const leases = new Map<string, Lease>();

  const conversationOf = (key: AgentNetworkStoreKey): string => idOf(key.namespace, key.contextId);
  const runsOf = (key: AgentNetworkStoreKey): readonly Run[] => [
    ...(byConversation.get(conversationOf(key)) ?? []),
  ];

  const hasEnded = (lease: Lease | undefined): boolean =>
    lease === undefined || lease.released || (durable && lease.until <= now());

  const renew = (owner: string, leaseMs: number): Lease => {
    const until = now() + leaseMs;
    const lease = leases.get(owner);
    if (!lease) {
      const first = { until, released: false, lapses: 0 };
      leases.set(owner, first);
      return first;
    }
    if (lease.released) return lease;
    if (hasEnded(lease)) lease.lapses++;
    lease.until = Math.max(lease.until, until);
    return lease;
  };

  const epochOf = (run: Run): number => run.closed?.epoch ?? run.tree.epoch - run.before.epoch;
  const refOf = (run: Run): RunRef => ({
    key: { namespace: run.key.namespace, contextId: run.key.contextId },
    runId: run.runId,
    epoch: epochOf(run),
  });

  const recordOf = (run: Run): RunRecord => {
    const { tree, closed, parentRunId, idempotencyKey } = run;
    return {
      ...refOf(run),
      open: closed === undefined,
      group: run.group,
      owner: closed?.owner ?? tree.owner,
      abandoned: closed === undefined && hasEnded(leases.get(tree.owner)),
      crashes: closed?.crashes ?? tree.crashes - run.before.crashes,
      rootRunId: run.rootRunId,
      ...(parentRunId !== undefined && { parentRunId }),
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      data: JSON.parse(run.data),
      ...(closed?.result !== undefined && { result: JSON.parse(closed.result) }),
    };
  };

  const find = (key: AgentNetworkStoreKey, runId: string): Run | undefined => {
    host.sweep();
    const run = byRunId.get(idOf(key.namespace, runId));
    return run?.key.contextId === key.contextId ? run : undefined;
  };

  /** The run of `ref` if its holder may write to it; throws otherwise. */
  const writable = (key: AgentNetworkStoreKey, { runId, epoch }: RunGuard): Run => {
    const run = find(key, runId);
    if (!run || run.closed || (epoch !== undefined && epochOf(run) !== epoch)) {
      throw new RunFencedError(runId);
    }
    return run;
  };

  const leftIn = (run: Run): RunMessage[] =>
    [...run.messages]
      .filter(([, message]) => !message.acknowledged)
      .map(([id, message]) => ({ run: refOf(run), id, body: JSON.parse(message.body) }));

  /** Takes an open run out of its tree; the last one takes the tree along. */
  const leave = (run: Run): void => {
    run.tree.open.delete(run);
    if (run.tree.open.size === 0) trees.delete(run.tree);
  };

  const recordsOf = (picked: Iterable<Tree>): RunRecord[] =>
    [...picked].flatMap((tree) => [...tree.open].map(recordOf));

  const runs: RunLedger = {
    durable,

    open: async (input) => {
      const { key, runId, group, owner, slot, idempotencyKey, start } = input;
      host.sweep();
      const parent =
        input.parent && writable({ ...input.parent.key, namespace: key.namespace }, input.parent);
      const startEventId = start.meta.eventId;
      const idempotencyId =
        idempotencyKey === undefined ? undefined : idOf(key.namespace, group, idempotencyKey);
      const known =
        (idempotencyId === undefined ? undefined : byIdempotencyKey.get(idempotencyId)) ??
        byRunId.get(idOf(key.namespace, runId));
      if (known) {
        const isRepeated =
          known.runId === runId &&
          known.startEventId !== undefined &&
          known.startEventId === startEventId &&
          !known.closed &&
          known.tree.owner === owner &&
          epochOf(known) === 1;
        if (isRepeated) renew(owner, input.leaseMs);
        return { status: isRepeated ? 'opened' : 'duplicate', run: recordOf(known) };
      }
      if (slot === 'exclusive') {
        const holder = runsOf(key).find(
          (run) => run.holdsPlace && !run.closed && run.group === group,
        );
        if (holder) return { status: 'busy', run: recordOf(holder) };
      }
      const tree = parent?.tree ?? { group, owner, epoch: 1, crashes: 0, open: new Set() };
      const run: Run = {
        key: { namespace: key.namespace, contextId: key.contextId },
        runId,
        group,
        tree,
        before: { epoch: tree.epoch - 1, crashes: tree.crashes },
        parentRunId: parent?.runId,
        rootRunId: parent?.rootRunId ?? runId,
        idempotencyKey,
        holdsPlace: slot !== 'none',
        startEventId,
        data: toJson(input.data),
        notes: new Map(),
        messages: new Map(),
        closed: undefined,
      };
      host.append(key, start);
      trees.add(tree);
      tree.open.add(run);
      byRunId.set(idOf(key.namespace, runId), run);
      if (idempotencyId !== undefined) byIdempotencyKey.set(idempotencyId, run);
      const conversation = conversationOf(key);
      const inConversation = byConversation.get(conversation) ?? new Set();
      byConversation.set(conversation, inConversation.add(run));
      renew(owner, input.leaseMs);
      return { status: 'opened', run: recordOf(run) };
    },

    get: async (key, runId) => {
      const run = find(key, runId);
      return run && recordOf(run);
    },

    close: async (ref, { event, result, acknowledge = [] } = {}) => {
      const known = find(ref.key, ref.runId);
      if (known?.closed && epochOf(known) === ref.epoch) {
        if (!event || host.has(ref.key, event.meta.eventId)) return leftIn(known);
      }
      const run = writable(ref.key, ref);
      host.append(ref.key, event);
      for (const id of acknowledge) {
        const message = run.messages.get(id);
        if (message) message.acknowledged = true;
      }
      run.closed = {
        epoch: epochOf(run),
        crashes: run.tree.crashes - run.before.crashes,
        owner: run.tree.owner,
        ...(result !== undefined && { result: toJson(result) }),
      };
      run.notes.clear();
      leave(run);
      return leftIn(run);
    },

    note: async (ref, id, value) => {
      const { notes } = writable(ref.key, ref);
      const stored = notes.get(id) ?? toJson(value);
      notes.set(id, stored);
      return JSON.parse(stored);
    },

    notes: async (ref) =>
      [...writable(ref.key, ref).notes].map(([id, value]) => ({ id, value: JSON.parse(value) })),

    send: async (key, runId, { id, body }) => {
      const run = find(key, runId);
      if (!run) return false;
      if (!run.messages.has(id)) {
        if (run.closed) return false;
        run.messages.set(id, { body: toJson(body), acknowledged: false });
      }
      return true;
    },

    heartbeat: async ({ owner, leaseMs, acknowledge = [] }) => {
      const { lapses } = renew(owner, leaseMs);
      for (const { run: ref, id } of acknowledge) {
        const run = find(ref.key, ref.runId);
        const message = run?.messages.get(id);
        const isMine = run && !run.closed && run.tree.owner === owner;
        if (isMine && message && epochOf(run) === ref.epoch) message.acknowledged = true;
      }
      const own = [...trees].filter((tree) => tree.owner === owner);
      return { lapses, messages: own.flatMap((tree) => [...tree.open].flatMap(leftIn)) };
    },

    claim: async ({ owner, leaseMs, group, limit }) => {
      if (renew(owner, leaseMs).released) return [];
      const abandoned = [...trees]
        .filter((tree) => {
          const isOther = tree.group === group && tree.owner !== owner;
          return isOther && hasEnded(leases.get(tree.owner));
        })
        .slice(0, limit);
      for (const tree of abandoned) {
        if (!leases.get(tree.owner)?.released) tree.crashes++;
        tree.owner = owner;
        tree.epoch++;
      }
      return recordsOf(abandoned);
    },

    owned: async (owner) => recordsOf([...trees].filter((tree) => tree.owner === owner)),

    release: async (owner) => {
      const lease = renew(owner, 0);
      if (!lease.released) lease.lapses++;
      lease.released = true;
    },
  };

  return {
    runs,
    check: (key, guard) => {
      writable(key, guard);
    },
    isBusy: (key) => runsOf(key).some((run) => !run.closed),
    forget: (key) => {
      for (const run of runsOf(key)) {
        byRunId.delete(idOf(key.namespace, run.runId));
        if (run.idempotencyKey !== undefined) {
          byIdempotencyKey.delete(idOf(key.namespace, run.group, run.idempotencyKey));
        }
        leave(run);
      }
      byConversation.delete(conversationOf(key));
    },
  };
}
