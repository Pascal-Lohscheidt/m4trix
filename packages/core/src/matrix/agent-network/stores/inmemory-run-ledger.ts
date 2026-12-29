import type { AgentNetworkStoreKey, StoredEvent } from './agent-network-store.js';
import {
  nobodyAfter,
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
  /** Told when the first run of a conversation that has events is open, and when none is any more. */
  readonly setBusy: (key: AgentNetworkStoreKey, isBusy: boolean) => void;
};

export type InMemoryRunLedger = {
  readonly runs: RunLedger;
  /** Throws `RunFencedError` unless the run of `guard` is open in `key` (for that owner). */
  readonly check: (key: AgentNetworkStoreKey, guard: RunGuard) => void;
  /** Whether this run is open. */
  readonly isOpen: (key: AgentNetworkStoreKey, runId: string) => boolean;
  /** Drops the records of the conversation. */
  readonly forget: (key: AgentNetworkStoreKey) => void;
  /** Drops the record of one run that it has, as if it had never been opened. */
  readonly forgetRun: (key: AgentNetworkStoreKey, runId: string) => void;
};

/**
 * A root run and its descendants, which always belong to one owner. Owner and epoch are kept once
 * for all of them, so a claim takes them over in one step.
 */
type Tree = {
  readonly network: string;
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
  /** What it and its conversation are found by. */
  readonly id: string;
  readonly conversation: string;
  readonly network: string;
  readonly tree: Tree;
  /** What the tree had been through before this run was opened: not the run's own claims. */
  readonly before: { readonly epoch: number; readonly crashes: number };
  readonly parentRunId: string | undefined;
  readonly rootRunId: string;
  readonly idempotencyKey: string | undefined;
  readonly holdsPlace: boolean;
  startEventId: string | undefined;
  readonly data: Json;
  notes: Map<string, Json>;
  /** Kept after `close`: a repeated `close` or `send` gets the same answer. */
  messages: Map<string, { readonly body: Json; acknowledged: boolean }>;
  /** Set by `close`: what the tree said then, and the result. */
  closed: (Pick<RunRecord, 'epoch' | 'crashes' | 'owner'> & { result?: Json }) | undefined;
};

type Lease = { until: number; released: boolean; lapses: number };

/** For closed runs, which get no notes and messages any more: one map for all of them. */
const nothing = new Map<string, never>();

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
  /** The open ones of a conversation, which may have had thousands of others. */
  const openIn = new Map<string, Set<Run>>();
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
    owner: run.closed?.owner ?? run.tree.owner,
  });

  const recordOf = (run: Run): RunRecord => {
    const { tree, closed, parentRunId, idempotencyKey } = run;
    return {
      ...refOf(run),
      open: closed === undefined,
      network: run.network,
      abandoned: closed === undefined && hasEnded(leases.get(tree.owner)),
      crashes: closed?.crashes ?? tree.crashes - run.before.crashes,
      rootRunId: run.rootRunId,
      ...(parentRunId !== undefined && { parentRunId }),
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      data: JSON.parse(run.data),
      ...(closed?.result !== undefined && { result: JSON.parse(closed.result) }),
    };
  };

  const find = (key: Parameters<RunLedger['get']>[0], runId: string): Run | undefined => {
    host.sweep();
    const run = byRunId.get(idOf(key.namespace, runId));
    const isThere = key.contextId === undefined || run?.key.contextId === key.contextId;
    return isThere ? run : undefined;
  };

  /** The run that has the idempotency key; failing that, the one that has the id. */
  const findNamed = (
    namespace: string,
    network: string,
    idempotencyKey: string | undefined,
    runId: string | undefined,
  ): Run | undefined =>
    (idempotencyKey === undefined
      ? undefined
      : byIdempotencyKey.get(idOf(namespace, network, idempotencyKey))) ??
    (runId === undefined ? undefined : byRunId.get(idOf(namespace, runId)));

  /** Whether it is the run that a writer has in mind, open or closed. */
  const isThat = (run: Run, { epoch, owner }: RunGuard): boolean => {
    const ref = refOf(run);
    return (epoch ?? ref.epoch) === ref.epoch && (owner ?? ref.owner) === ref.owner;
  };

  /** The run of `guard` if its holder may write to it; throws otherwise. */
  const writable = (key: AgentNetworkStoreKey, guard: RunGuard): Run => {
    const run = find(key, guard.runId);
    if (!run || run.closed || !isThat(run, guard)) throw new RunFencedError(guard.runId);
    return run;
  };

  const leftIn = (run: Run): RunMessage[] =>
    [...run.messages]
      .filter(([, message]) => !message.acknowledged)
      .map(([id, message]) => ({ run: refOf(run), id, body: JSON.parse(message.body) }));

  /** Puts `run` among those of a conversation, in one of the two maps by conversation. */
  const enter = (runsIn: Map<string, Set<Run>>, run: Run): void => {
    const { conversation } = run;
    runsIn.set(conversation, (runsIn.get(conversation) ?? new Set()).add(run));
  };

  const leaveConversation = (runsIn: Map<string, Set<Run>>, run: Run): void => {
    const { conversation } = run;
    const inConversation = runsIn.get(conversation);
    inConversation?.delete(run);
    if (inConversation?.size === 0) runsIn.delete(conversation);
  };

  /** Takes an open run out of its tree; the last one takes the tree along. */
  const leave = (run: Run): void => {
    leaveConversation(openIn, run);
    if (!openIn.has(run.conversation)) host.setBusy(run.key, false);
    run.tree.open.delete(run);
    if (run.tree.open.size === 0) trees.delete(run.tree);
  };

  const recordsOf = (picked: Iterable<Tree>): RunRecord[] =>
    [...picked].flatMap((tree) => [...tree.open].map(recordOf));

  const runs: RunLedger = {
    durable,

    open: async (input) => {
      const { key, runId, network, owner, slot, idempotencyKey, start } = input;
      host.sweep();
      const parent =
        input.parent && writable({ ...input.parent.key, namespace: key.namespace }, input.parent);
      const id = idOf(key.namespace, runId);
      const conversation = conversationOf(key);
      const startEventId = start?.meta.eventId;
      const data = toJson(input.data);
      const idempotencyId =
        idempotencyKey === undefined ? undefined : idOf(key.namespace, network, idempotencyKey);
      const known = findNamed(key.namespace, network, idempotencyKey, runId);
      if (known) {
        const isSameStart = start
          ? startEventId !== undefined && known.startEventId === startEventId
          : known.data === data;
        const isRepeated =
          known.runId === runId &&
          isSameStart &&
          !known.closed &&
          known.tree.owner === owner &&
          epochOf(known) === 1;
        if (isRepeated) renew(owner, input.leaseMs);
        return { status: isRepeated ? 'opened' : 'duplicate', run: recordOf(known) };
      }
      if (slot === 'exclusive') {
        const holder = [...(openIn.get(conversation) ?? [])].find(
          (run) => run.holdsPlace && run.network === network,
        );
        if (holder) return { status: 'busy', run: recordOf(holder) };
      }
      const tree = parent?.tree ?? { network, owner, epoch: 1, crashes: 0, open: new Set() };
      const run: Run = {
        key: { namespace: key.namespace, contextId: key.contextId },
        runId,
        id,
        conversation,
        network,
        tree,
        before: { epoch: tree.epoch - 1, crashes: tree.crashes },
        parentRunId: parent?.runId,
        rootRunId: parent?.rootRunId ?? runId,
        idempotencyKey,
        holdsPlace: slot !== 'none',
        startEventId,
        data,
        notes: new Map(),
        messages: new Map(),
        closed: undefined,
      };
      host.append(key, start);
      trees.add(tree);
      tree.open.add(run);
      byRunId.set(id, run);
      if (idempotencyId !== undefined) byIdempotencyKey.set(idempotencyId, run);
      enter(byConversation, run);
      if (!openIn.has(conversation)) host.setBusy(run.key, true);
      enter(openIn, run);
      renew(owner, input.leaseMs);
      return { status: 'opened', run: recordOf(run) };
    },

    get: async (key, runId) => {
      const run = find(key, runId);
      return run && recordOf(run);
    },

    find: async ({ namespace, network, idempotencyKey, runId }) => {
      host.sweep();
      const run = findNamed(namespace, network, idempotencyKey, runId);
      return run && recordOf(run);
    },

    close: async (ref, { event, result, acknowledge = [] } = {}) => {
      const known = find(ref.key, ref.runId);
      if (known?.closed && isThat(known, ref)) {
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
      run.startEventId = undefined;
      run.notes = nothing;
      if (run.messages.size === 0) run.messages = nothing;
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

    claim: async ({ owner, leaseMs, network, limit }) => {
      if (renew(owner, leaseMs).released) return [];
      const abandoned = [...trees]
        .filter((tree) => {
          const isOther = tree.network === network && tree.owner !== owner;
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

    releaseRun: async (ref) => {
      const run = find(ref.key, ref.runId);
      if (!run || run.closed || !isThat(run, ref)) return;
      const nobody = nobodyAfter(ref.owner);
      leases.set(nobody, { until: now(), released: true, lapses: 0 });
      run.tree.owner = nobody;
    },
  };

  const drop = (run: Run): void => {
    byRunId.delete(run.id);
    if (run.idempotencyKey !== undefined) {
      byIdempotencyKey.delete(idOf(run.key.namespace, run.network, run.idempotencyKey));
    }
    if (!run.closed) leave(run);
    leaveConversation(byConversation, run);
  };

  return {
    runs,
    check: (key, guard) => {
      writable(key, guard);
    },
    isOpen: (key, runId) => {
      const run = find(key, runId);
      return run !== undefined && !run.closed;
    },
    forget: (key) => {
      for (const run of runsOf(key)) drop(run);
    },
    forgetRun: (key, runId) => drop(find(key, runId) as Run),
  };
}
