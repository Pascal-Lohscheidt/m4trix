import { Effect } from 'effect';
import type * as Duration from 'effect/Duration';
import { letGoOfTimer, someMillisOf } from '../duration.js';
import type { NetworkLogger } from '../logger.js';
import { assertPrincipal, type Principal } from '../principal.js';
import { noopRunTraceScope } from '../tracing/network-tracer.js';
import { mergeUsage, type RunUsage } from '../usage.js';
import { AT_ONCE, closeFor, endOfRun, tellEnded } from './abandoned-runs.js';
import type { AgentNetwork } from './agent-network.js';
import { isQuestion } from './agent-network-event.js';
import { ConfiguredChannel } from './channel.js';
import { recallAnswer } from './child-answer.js';
import {
  type BegunRun,
  childEnded,
  childStarted,
  isTold,
  type Link,
  linkChild,
  PARENT_ENDED,
} from './child-runs.js';
import {
  carriedNote,
  isGivenBack,
  isNoted,
  lastedNote,
  type Progress,
  pastOf,
  readNote,
  storedIn,
} from './crashes-in-vain.js';
import type { EarlierChild } from './earlier-invocation.js';
import { type EarlierWork, readEarlierWork } from './earlier-work.js';
import { settleEnd } from './ended-traces.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { storeKeyOf } from './history.js';
import { inTime } from './in-time.js';
import { beatOf, type Ownership } from './ownership.js';
import { internalsOf } from './plane-internals.js';
import { type Replay, replayRun } from './replay.js';
import {
  isOfRun,
  outcomeOf,
  type RunData,
  type RunResult,
  reportIn,
  resultOf,
} from './run-data.js';
import { createHandleReader } from './run-handle.js';
import {
  type ChildEndedPayload,
  type ChildStartedEnvelope,
  isReservedEventName,
  type RunEndUsage,
  type RunLifecycleEnvelope,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { ClaimedRun, RunStarter } from './run-starter.js';
import type { KeepClaims, KeptClaims, PrincipalOf, StoredPrincipal } from './stored-principal.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { lateAnswerTo } from './stores/bounded-store.js';
import {
  isFencedError,
  type RunLedger,
  type RunMessage,
  type RunRecord,
} from './stores/run-ledger.js';
import { createSuspects } from './suspects.js';
import { createTreeAttempts, type Tree } from './tree-attempts.js';

/**
 * How a started network carries on runs whose process is gone (`network.start({ recovery })`). It
 * needs a store that other processes share, such as the one for Postgres.
 */
export type RecoveryOptions = {
  /**
   * What to store of the principal of a run besides its `id`, for `principal` below. Default: nothing.
   * Needed when the claims are not the same for all runs with that `id`: a team shares a chat, or a
   * user has several roles and picks one.
   *
   * Return an object of plain JSON. For anything else the run does not start. Keep who it is, not what
   * they may do, and no tokens: the store has it for as long as the run. Runs that agents begin have
   * what was kept for the run they are begun in. It is not asked for runs of `network.expose(…)`, which
   * has no `recovery`.
   */
  readonly keep?: (principal: Principal) => KeptClaims | undefined;
  /**
   * Makes the principal of a run that another process has begun, or was sent the event of
   * (`whenBusy: 'steer'`). The store only has its `id`, and what `keep` returned: `kept`. Look up what
   * they may do now. Without this function, agents and tools get `{ ...kept, id }`. `undefined`: there
   * is no such principal any more, and the run fails with the kind `abandoned`.
   *
   * It has 10 seconds. When it takes longer, or throws, it is asked again for 5 minutes, and then the
   * run fails with the kind `abandoned`, too. The runs of other principals do not wait for that.
   */
  readonly principal?: (
    id: string,
    stored: StoredPrincipal,
  ) => Principal | undefined | Promise<Principal | undefined>;
  /** How often it looks for such runs. Default: five times in a `lease`, at least every 2 seconds. */
  readonly poll?: Duration.Input;
  /**
   * How many processes in a row may crash with a run while its agents get nothing done: no event of
   * theirs is stored, and no step of `ctx.once`. Then it fails with the kind `abandoned`, as it may be
   * what they crash of. Default 3.
   *
   * After two of these crashes, a run goes on only once the others do, and one such run after the
   * other: so it does not take them with it.
   */
  readonly maxCrashes?: number;
};

type Settings = {
  readonly principal: PrincipalOf;
  readonly keep: KeepClaims | undefined;
  readonly pollMs: number | undefined;
  readonly maxCrashes: number;
};

const DEFAULT_CRASHES = 3;
/** After so many crashes in vain a tree of runs may be the reason (see `createSuspects`). */
const SUSPECT = 2;
/** How long `recovery.principal` may take. */
const PRINCIPAL_MS = 10_000;

/** What `recovery` says, checked; `undefined` when nothing is to be carried on. */
export function pickRecovery(
  recovery: false | RecoveryOptions | undefined,
  where: string,
): Settings | undefined {
  if (recovery === false) return undefined;
  const {
    principal = (id: string, { kept }: StoredPrincipal) => ({ ...kept, id }),
    keep,
    poll,
    maxCrashes = DEFAULT_CRASHES,
  } = recovery ?? {};
  if (typeof principal !== 'function') {
    throw new Error(`${where}: recovery.principal must be a function that takes the id of one`);
  }
  if (keep !== undefined && typeof keep !== 'function') {
    throw new Error(`${where}: recovery.keep must be a function that takes a principal`);
  }
  if (!Number.isInteger(maxCrashes) || maxCrashes < 1) {
    throw new Error(
      `${where}: recovery.maxCrashes must be a positive integer, got ${String(maxCrashes)}`,
    );
  }
  const pollMs = poll === undefined ? undefined : someMillisOf(poll, `${where}: recovery.poll`);
  return { principal: checked(principal), keep, pollMs, maxCrashes };
}

/** Rejects when `find` gives something else than the principal it is asked for, or nothing in time. */
const checked =
  (find: NonNullable<RecoveryOptions['principal']>): PrincipalOf =>
  async (id, stored) => {
    const asked = Promise.resolve(find(id, stored));
    const principal = await inTime(asked, PRINCIPAL_MS, 'recovery.principal');
    if (principal === undefined) return undefined;
    assertPrincipal(principal, 'recovery.principal');
    if (principal.id === id) return principal;
    throw new Error(
      `recovery.principal: was asked for ${JSON.stringify(id)} and returned another principal`,
    );
  };

type Known = {
  readonly notes: Awaited<ReturnType<RunLedger['notes']>>;
  readonly sent: readonly RunMessage[];
};

/** A run that was begun in one of `Found`, and is not carried on with it. */
type StoredRun = { readonly record: RunRecord; readonly log: readonly StoredEvent[] };

/** An open run of a process that is gone, with all that the store has of it. */
type Found = {
  readonly record: RunRecord;
  readonly data: RunData;
  readonly meta: RunMeta;
  readonly work: EarlierWork;
  readonly principal: Principal | undefined;
  /** The runs that were begun in it and are over. */
  readonly ended: ReadonlyMap<string, StoredRun>;
  /** The detached runs that were begun in it by agents who are not done yet, as far as there are any. */
  readonly detached: ReadonlyMap<string, StoredRun>;
  /** How many runs were begun in those that are over. */
  readonly begunInEnded: number;
  /** See `Progress`. */
  readonly stored: number;
};

/** How a run ended, when its log says so. */
type StoredEnd = { readonly result: RunResult };

export type Recovery = {
  readonly begin: () => void;
  /**
   * It takes over no more runs. Those that it has by now it still carries on, until `leave`, but for
   * those that may be what other processes have crashed of. Others that nobody works on are not ended
   * in the meantime: they are for another process.
   */
  readonly stop: () => void;
  /** Resolves when those have begun for which that needs nothing more than an answer. */
  readonly settled: () => Promise<unknown>;
  /** From now on none begins here. */
  readonly leave: () => void;
  /** The app is gone. */
  readonly end: () => void;
};

/** Looks for runs that nobody works on, for as long as the app goes on, and carries them on in it. */
export function createRecovery(own: {
  readonly network: AgentNetwork;
  readonly plane: EventPlane;
  readonly starter: RunStarter;
  readonly ownership: Ownership;
  readonly store: AgentNetworkStore;
  /** That of the store. */
  readonly ledger: RunLedger;
  readonly settings: Settings;
}): Recovery {
  const { network, plane, starter, ownership, store, ledger, settings } = own;
  const { maxCrashes, pollMs = beatOf(network.getLeaseMillis()) } = settings;
  const internals = internalsOf(plane);
  const logger: Required<NetworkLogger> = internals.logger;
  const { abandoned, reports } = network.getRunPlaces(store);
  const readStored = createHandleReader(plane);
  const channelNames = (): string[] => [...network.getChannels().keys()];
  let isStopped = false;
  let isLeaving = false;
  let stopSuspects!: () => void;
  const suspectsStopped = new Promise<void>((resolve) => {
    stopSuspects = resolve;
  });

  /* ─── Reading ─── */

  /**
   * `known`: what is noted of the first run, and what others have sent to them all that nobody is done
   * with. `isRead` is called when the store has said all: who the principals are, the app has to say.
   */
  const read = async (tree: Tree, known: Known, isRead: () => void): Promise<Found[]> => {
    const ids = new Set(tree.map(({ runId }) => runId));
    const principals = new Map<string, Promise<Principal | undefined>>();
    /** Runs with the same one ask for it once, as the first of them: that is the outermost. */
    const principalOf = async ({ key, runId, data }: RunRecord): Promise<Principal | undefined> => {
      const { principalId, kept } = data as RunData;
      if (principalId === undefined) return undefined;
      const name = JSON.stringify([principalId, kept]);
      const stored = { kept, runId, contextId: key.contextId };
      const known = principals.get(name) ?? settings.principal(principalId, stored);
      principals.set(name, known);
      return known;
    };
    const reading = Promise.all(
      tree.map(async (record) => {
        const { key, runId, epoch } = record;
        const data = record.data as RunData;
        const { principalId } = data;
        const [log, notes] = await Promise.all([
          store.readRun(key, runId),
          record === tree[0] ? known.notes : ledger.notes(record),
        ]);
        const work = readEarlierWork({
          ...{ epoch, log, notes },
          sent: known.sent.filter(({ run }) => run.runId === runId),
        });
        const [{ ended, begun }, detached] = await Promise.all([
          readEnded(log, principalId, ids),
          readDetached(work, principalId),
        ]);
        return {
          record,
          data,
          meta: { runId, contextId: key.contextId },
          work,
          ended,
          detached,
          begunInEnded: begun,
          stored: storedIn(log, notes, data.start.eventId),
        };
      }),
    );
    const [runs, found] = await Promise.all([
      reading.then((runs) => {
        isRead();
        return runs;
      }),
      Promise.all(tree.map(principalOf)),
    ]);
    return runs.map((run, i) => ({ ...run, principal: found[i] }));
  };

  /** The runs begun in the run of `log` that are over, and how many were begun in all of those. */
  const readEnded = async (
    log: readonly StoredEvent[],
    principalId: string | undefined,
    open: ReadonlySet<string>,
  ): Promise<{ ended: Map<string, StoredRun>; begun: number }> => {
    const ended = new Map<string, StoredRun>();
    let begun = 0;
    await Promise.all(
      childrenIn(log).map(async ({ payload: { runId, contextId } }) => {
        if (open.has(runId)) return;
        const key = storeKeyOf({ contextId, ...(principalId !== undefined && { principalId }) });
        const record = await ledger.get(key, runId);
        if (record && ownership.isOver(record)) {
          throw new Error(`the store does not know yet that run ${runId} is over`);
        }
        if (!record || record.open) return;
        const itsLog = await store.readRun(key, runId);
        ended.set(runId, { record, log: itsLog });
        begun += startedIn(itsLog).length + (await readEnded(itsLog, principalId, open)).begun;
      }),
    );
    return { ended, begun };
  };

  /** The detached runs that agents have begun in the run of `work`, and are to begin again. */
  const readDetached = async (
    work: EarlierWork,
    principalId: string | undefined,
  ): Promise<Map<string, StoredRun>> => {
    const detached = new Map<string, StoredRun>();
    await Promise.all(
      detachedIn(work, { by: 'those at work' }).map(async ({ payload: { runId, contextId } }) => {
        const key = storeKeyOf({ contextId, ...(principalId !== undefined && { principalId }) });
        const record = await ledger.get(key, runId);
        if (record) detached.set(runId, { record, log: await store.readRun(key, runId) });
      }),
    );
    return detached;
  };

  /* ─── Carrying on ─── */

  /**
   * Ends open runs without giving them to anybody. The ones that were begun in others come last. With
   * a `RunResult`, the end of the run is in the store.
   */
  const close = (runs: ReadonlyArray<readonly [RunRecord, RunOutcome | StoredEnd]>): void => {
    const { foundBy } = internals;
    const ending = [...runs].reverse().map(([record, end]) => {
      const isStored = 'result' in end;
      const outcome = isStored ? outcomeOf(end.result) : end;
      const { principalId } = record.data as RunData;
      const { contextId } = record.key;
      const event = endOfRun({ ...record, contextId, principalId }, outcome, channelNames());
      const { ended } = settleEnd(ownership, record, async () => {
        await closeFor(
          foundBy,
          ownership,
          record,
          isStored ? end : { event, result: resultOf(event) },
        );
        return outcome;
      });
      return ended;
    });
    tellEnded(foundBy, ending.reverse());
  };

  /** A tree of runs, a parent before those begun in it. Throws when this process takes none. */
  const carryOn = (tree: readonly Found[]): void => {
    const totals = totalsOf(
      tree,
      (found) =>
        childrenOf(found, tree).filter(({ start }) => start).length +
        detachedIn(found.work, { by: 'those done' }).length,
    );
    const taken = new Map<
      string,
      { found: Found; claimed: ClaimedRun; isReplayed: Promise<void> }
    >();
    const over = new Map<string, RunOutcome | StoredEnd>();
    for (const found of tree) {
      const { record, data, meta, work, principal } = found;
      const { runId, parentRunId } = record;
      const parent = parentRunId === undefined ? undefined : taken.get(parentRunId);
      const itsEnd = work.log.map(resultOf).find((result) => result !== undefined);
      if (itsEnd) {
        over.set(runId, { result: itsEnd });
        continue;
      }
      if (parentRunId !== undefined) {
        // It ends with what it was begun in, or that run says already how it has ended.
        const outcome =
          parent && !isUnwanted(parent.found, data) ? endedAs(parent.found, runId) : PARENT_ENDED;
        if (outcome) {
          over.set(runId, outcome);
          continue;
        }
      }
      const link = parent && linkTo(parent.found, found, () => claimed);
      let replayed = (): void => {};
      const isReplayed = new Promise<void>((resolve) => {
        replayed = resolve;
      });
      const replay: Replay = {
        internals,
        meta,
        principalId: data.principalId,
        data,
        work,
        unsaid: () => unsaidIn(found, tree),
        isForAgents: (event) => !isUntold(found, tree, event),
        recall: (ended) => recallAnswer(store, ended),
        end: (outcome) => plane.endRun(meta, outcome),
      };
      const claimed = starter.resume({
        record,
        work,
        meta,
        principal,
        event: startOf(found),
        children: childrenOf(found, tree),
        begun: link ? link.begun : begunAs(found),
        ...(totals.get(runId) as Totals),
        // The one it was begun in decides first whether both go on.
        replay: Effect.promise(async () => parent?.isReplayed).pipe(
          Effect.andThen(Effect.sync(() => link?.introduced())),
          Effect.andThen(replayRun(replay)),
          Effect.ensuring(Effect.sync(replayed)),
        ),
      });
      link?.hold();
      if (parent && isTold({ internals, parent: internals.runOf(parent.found.meta) })) {
        claimed.askers.asked();
      }
      taken.set(runId, { found, claimed, isReplayed });
      starter.fork(
        Effect.ensuring(
          claimed.carryOut,
          Effect.sync(() => link?.onCarriedOut()),
        ),
      );
    }
    close(
      tree.flatMap(({ record }) => {
        const outcome = over.get(record.runId);
        return outcome ? [[record, outcome] as const] : [];
      }),
    );
    warnOfUnknown(tree);
  };

  /** What ties a run to the one that it was begun in, which this process carries on as well. */
  const linkTo = (parent: Found, child: Found, claimed: () => ClaimedRun): Link => {
    const { begunBy } = child.data;
    return linkChild(
      {
        internals,
        parent: internals.runOf(parent.meta),
        started: startedOf(parent, child),
        isAwaited: begunBy?.isAwaited === true,
        by: begunBy?.tool,
        ...channelsOf(child),
        scope: noopRunTraceScope(parent.meta),
      },
      claimed,
    );
  };

  /** What a run has of the one it was begun in when it is no part of that. */
  const begunAs = (found: Found): BegunRun | undefined => {
    const { origin, within } = found.data;
    if (!origin && !within) return undefined;
    const { runId, contextId, agentId, tool } = origin ?? {};
    return {
      ...channelsOf(found),
      introduced: Effect.void,
      trace:
        runId === undefined || contextId === undefined || agentId === undefined
          ? {}
          : { detachedFrom: { runId, contextId, agentId, ...(tool && { tool }) } },
      ...(origin && { origin }),
    };
  };

  const channelsOf = ({ data: { within } }: Found): Pick<BegunRun, 'publishesTo' | 'tasks'> => {
    const known = network.getChannels();
    const named = (names: readonly string[] = []): ConfiguredChannel[] =>
      names.map((name) => known.get(name as never) ?? new ConfiguredChannel(name as never));
    return { publishesTo: named(within?.publishesTo), tasks: named(within?.tasks) };
  };

  const introductions = new WeakMap<Found, ChildStartedEnvelope>();
  /** What `parent` says of the beginning of `child`, or would have said next. */
  const startedOf = (parent: Found, child: Found): ChildStartedEnvelope => {
    const isOf = ({ payload }: ChildStartedEnvelope): boolean => payload.runId === child.meta.runId;
    const started =
      introductions.get(child) ??
      childrenIn(parent.work.log).find(isOf) ??
      introductionOf(parent, child);
    introductions.set(child, started);
    return started;
  };
  const introductionOf = (parent: Found, child: Found): ChildStartedEnvelope => {
    const { begunBy, start } = child.data;
    const { causationId, tool, agentId = '' } = begunBy ?? {};
    const isTrigger = ({ meta }: StoredEvent): boolean => meta.eventId === causationId;
    const correlationId = parent.work.log.find(isTrigger)?.meta.correlationId;
    return {
      ...childStarted(
        {
          ...ownMeta(parent),
          ...(correlationId !== undefined && { correlationId }),
          ...(causationId !== undefined && { causationId }),
          ...(tool && { toolCallId: tool.toolCallId }),
          depth: startOf(child).meta.depth ?? 1,
        },
        { ...child.meta, event: start.name, agentId },
      ),
    };
  };

  /** The runs that agents have begun in the run of `found`: in the order in which they did. */
  const childrenOf = (found: Found, tree: readonly Found[]): EarlierChild[] => {
    const { meta, work, ended, detached } = found;
    const open = new Map(
      tree.flatMap((child) =>
        child.record.parentRunId === meta.runId ? [[child.meta.runId, child] as const] : [],
      ),
    );
    const childOf = (started: ChildStartedEnvelope, record: RunRecord, log: EarlierWork['log']) => {
      const { start, begunBy } = record.data as RunData;
      const { eventId } = start;
      const stored = log.find((event) => event.meta.eventId === eventId);
      return {
        started,
        start: { eventId, ...(stored && { payload: stored.payload }) },
        isAwaited: begunBy?.isAwaited === true,
      };
    };
    const said = startedIn(work.log).flatMap((started): EarlierChild[] => {
      const { runId, detached: isDetached } = started.payload;
      const child = open.get(runId);
      open.delete(runId);
      if (child) return [childOf(started, child.record, child.work.log)];
      const other = ended.get(runId) ?? detached.get(runId);
      if (other) return [childOf(started, other.record, other.log)];
      // It never began. One that is a part of the run is said to be over, and begun as another one.
      return isDetached ? [{ started, start: undefined, isAwaited: false }] : [];
    });
    const unsaid = [...open.values()].map((child) =>
      childOf(startedOf(found, child), child.record, child.work.log),
    );
    return [...said, ...unsaid];
  };

  /** What the process before this one did not come to say in the run any more. */
  const unsaidIn = (found: Found, tree: readonly Found[]): ReturnType<Replay['unsaid']> => {
    const { meta, work, ended } = found;
    const unsaid: Array<{ envelope: RunLifecycleEnvelope; toAgents: boolean }> = [];
    const isSaid = (name: string, runId: string): boolean =>
      work.log.some((event) => event.name === name && (event.payload as RunMeta).runId === runId);

    for (const { agentId, eventId, error, ask } of work.notes.handled) {
      const isError = ({ name, meta, payload }: StoredEvent): boolean =>
        name === RunLifecycleEvent.agentError &&
        meta.causationId === eventId &&
        (payload as { agentId: string }).agentId === agentId;
      if (!error || work.log.some(isError)) continue;
      const trigger = work.log.find((event) => event.meta.eventId === eventId);
      unsaid.push({
        envelope: {
          name: RunLifecycleEvent.agentError,
          meta: {
            ...ownMeta(found),
            causationId: eventId,
            ...(ask !== undefined && { correlationId: ask }),
          },
          payload: { agentId, trigger: trigger?.name ?? '', error },
        },
        toAgents: false,
      });
    }
    for (const child of tree) {
      const isChild = child.record.parentRunId === meta.runId;
      if (!isChild || isSaid(RunLifecycleEvent.childStarted, child.meta.runId)) continue;
      unsaid.push({ envelope: startedOf(found, child), toAgents: false });
    }
    const isListenedTo = isTold({ internals, parent: internals.runOf(meta) });
    const isOpen = (runId: string): boolean => tree.some((child) => child.meta.runId === runId);
    for (const started of childrenIn(work.log)) {
      const { runId } = started.payload;
      if (isSaid(RunLifecycleEvent.childEnded, runId)) continue;
      const child = ended.get(runId);
      if (!child) {
        if (isOpen(runId)) continue;
        // It was in line for its conversation, and never began.
        const envelope = childEnded(started, PARENT_ENDED, undefined, internals.payloads);
        unsaid.push({ envelope, toAgents: false });
        continue;
      }
      const { until = [], start, begunBy } = child.record.data as RunData;
      const outcome = outcomeOf(child.record.result as RunResult);
      const answer = child.log.find(
        ({ name, meta }) => until.includes(name) && meta.eventId !== start.eventId,
      );
      unsaid.push({
        envelope: childEnded(
          started,
          outcome,
          answer && outcome.status === 'completed' ? readStored(answer) : undefined,
          internals.payloads,
        ),
        toAgents: begunBy?.isAwaited !== true && isListenedTo,
      });
    }
    return unsaid;
  };

  /** Two versions of an app share a store while the new one is rolled out. */
  const warnOfUnknown = (tree: readonly Found[]): void => {
    const agents = new Set<string>();
    const events = new Set<string>();
    for (const { work, data } of tree) {
      // Those that it had, and those that are known by what they have stored.
      for (const agentId of [...(data.agents ?? []), ...work.agentIds]) {
        if (!internals.agentOf(agentId)) agents.add(agentId);
      }
      const questions = new Set(
        work.log.filter(({ meta }) => isQuestion(meta)).map(({ meta }) => meta.eventId),
      );
      for (const event of work.log) {
        const { name, meta } = event;
        // What only an `ask` knows is an answer from outside.
        const isAnswer = meta.agentId === undefined && questions.has(meta.correlationId);
        const isKnown = internals.payloads.isKnown(name) || isReservedEventName(name) || isAnswer;
        if (!isKnown && internals.listenersOf(event).length === 0) events.add(name);
      }
    }
    if (agents.size === 0 && events.size === 0) return;
    const { runId } = (tree[0] as Found).meta;
    const list = (names: Set<string>): string => [...names].map((name) => `"${name}"`).join(', ');
    logger.warn(
      `[m4trix] run ${runId} began in another version of this network, which had ` +
        [
          ...(agents.size > 0 ? [`the agents ${list(agents)}`] : []),
          ...(events.size > 0 ? [`the events ${list(events)}`] : []),
        ].join(' and ') +
        ': what those still had to do is left out, and the run goes on without them',
      { runId, agentIds: [...agents], events: [...events] },
    );
  };

  /* ─── Looking ─── */

  let hasFailed = false;
  const onStoreAway = (error: unknown): void => {
    if (!hasFailed && !isLeaving) {
      logger.error(
        '[m4trix] could not carry on the runs of a process that is gone, trying again:',
        error,
      );
    }
    hasFailed = true;
  };
  /** It may have been given runs that it does not know of: an answer got lost, or came too late. */
  let mayHaveMore = false;
  const lookForMore = (): void => {
    mayHaveMore = true;
  };

  /** Whether something of this run is still here, from before another process had it. */
  const isStillHere = ({ runId }: RunRecord): boolean =>
    network.getRunRegistry().has(runId) || !internals.forgetLost(runId);

  /** Takes over a tree of runs, and resolves with those that are to be carried on. */
  const take = async (records: Tree): Promise<Tree> => {
    const runs: RunRecord[] = [];
    for (const record of records) {
      const owed = reportIn(record.data);
      if (owed) {
        reports.takeOver(ownership, record, owed);
        starter.tellEnd(owed);
      } else if (!isOfRun(record)) {
        void ownership.settle(record, () => closeFor(internals.foundBy, ownership, record));
      } else runs.push(record);
    }
    // Their end was stored, or is about to be told, before the process was gone.
    return runs.filter((record) => {
      const owed = records
        .map(({ data }) => reportIn(data))
        .find((it) => it?.run.runId === record.runId);
      if (owed) close([[record, outcomeOf(owed.result)]]);
      return !owed;
    });
  };

  const suspects = createSuspects({
    isStuck: async (tree) => {
      if (!network.getRunRegistry().has((tree[0] as RunRecord).runId)) return false;
      try {
        return (await storedNow(tree)) === begunWith.get(tree[0] as RunRecord);
      } catch (error) {
        // One of its runs is over.
        return !isFencedError(error);
      }
    },
    onLasted: async ([first]) => {
      const { id, value } = lastedNote(first as RunRecord);
      await ledger.note(first as RunRecord, id, value).catch(() => {});
    },
    findUnwanted: (trees) => findUnwanted(trees).catch(() => new Set<Tree>()),
    everyMs: beatOf(network.getLeaseMillis()),
  });
  /** By the first run of a tree: what the store had of it when it was begun here (see `Progress`). */
  const begunWith = new WeakMap<RunRecord, number>();
  const storedNow = async (tree: Tree): Promise<number> => {
    const stored = tree.map(async (record) => {
      const { start } = record.data as RunData;
      const log = store.readRun(record.key, record.runId);
      return storedIn(await log, await ledger.notes(record), start.eventId);
    });
    return sumOf(await Promise.all(stored));
  };

  /** By the first run of a tree: what is left of it without those that somebody has cancelled. */
  const left = new WeakMap<RunRecord, Tree>();
  const leftOf = (tree: Tree): Tree => left.get(tree[0] as RunRecord) ?? tree;

  /**
   * Those of `trees`, which wait for their turn, that are over, or somebody else's. It ends what was
   * cancelled meanwhile. A deleted conversation says nothing, so it asks what is left: once for all.
   */
  const findUnwanted = async (trees: readonly Tree[]): Promise<ReadonlySet<Tree>> => {
    const [sent, owned] = await Promise.all([
      ownership.sentTo(trees.flatMap(leftOf)),
      ledger.owned(ownership.owner()),
    ]);
    const nameOf = ({ key, runId, epoch }: RunRecord): string =>
      JSON.stringify([key.namespace, runId, epoch]);
    const isMine = new Set(owned.map(nameOf));
    const unwanted = new Set<Tree>();
    await Promise.all(
      trees.map(async (tree) => {
        const first = tree[0] as RunRecord;
        if (!isMine.has(nameOf(first))) {
          for (const record of leftOf(tree)) ownership.forget(record);
          // Those that were begun in it may be in other conversations, and are to end as well.
          lookForMore();
          unwanted.add(tree);
          return;
        }
        const of = [ownership, internals.foundBy] as const;
        const { open } = await abandoned.endCancelled(leftOf(tree), ...of, sent);
        left.set(first, open);
        if (open.length === 0) unwanted.add(tree);
      }),
    );
    return unwanted;
  };

  /**
   * Has a tree go on, or ends it. One that may be what other processes have crashed of waits for its
   * turn first.
   */
  const goOn = async (tree: Tree, isRead: () => void, isItsTurn = false): Promise<void> => {
    const first = tree[0] as RunRecord;
    // Nobody is to work on those again.
    const { open, sent } = await abandoned.endCancelled(leftOf(tree), ownership, internals.foundBy);
    left.set(first, open);
    if (open.length === 0) return;
    const notes = await ledger.notes(first);
    const { unread, lasted } = pastOf(first, notes);
    const giveUp = (crashes: number): Promise<void> => {
      const why =
        `${crashes} processes in a row have crashed, or were silent for too long, while they had it, ` +
        'and it got no further';
      return abandoned.endAll(open, ownership, internals.foundBy, why);
    };
    const waitForTurn = (crashes: number): Promise<void> => {
      const { runId } = first;
      logger.warn(
        `[m4trix] run ${runId} may be the reason for the crash of ${crashes} processes in a row, as it ` +
          'got no further in any of them. It goes on after the others, one such run at a time',
        { runId },
      );
      isRead();
      const itsTurn = suspects.inTurn(open, lasted, () => goOn(open, isRead, true));
      return Promise.race([itsTurn, suspectsStopped]);
    };
    if (unread >= Math.max(maxCrashes, DEFAULT_CRASHES)) return giveUp(unread);
    if (unread >= SUSPECT && !isItsTurn) return waitForTurn(unread);
    const reading = readNote(first);
    const isLate = isGivenBack(first, notes);
    if (!isLate) await ledger.note(first, reading.id, reading.value);
    const found = await read(open, { notes, sent }, isRead);
    if (isLeaving) return;
    const now: Progress = {
      stored: sumOf(found.map(({ stored }) => stored)),
      ended: sumOf(found.map(({ ended, begunInEnded }) => ended.size + begunInEnded)),
    };
    const { inVain } = pastOf(first, notes, now);
    if (inVain >= maxCrashes) return giveUp(inVain);
    if (inVain >= Math.min(SUSPECT, maxCrashes - 1 || 1) && !isItsTurn) return waitForTurn(inVain);
    if (found.some(({ data, principal }) => data.principalId !== undefined && !principal)) {
      return abandoned.endAll(
        open,
        ownership,
        internals.foundBy,
        'its principal is not known any more',
      );
    }
    const carried = carriedNote(first, now);
    if (!isNoted(first, notes, now)) {
      if (isLate) await ledger.note(first, reading.id, reading.value);
      await ledger.note(first, carried.id, carried.value);
      if (isLeaving) return;
    }
    begunWith.set(first, now.stored);
    carryOn(found);
  };

  /** Those that are about to go on, or to end. */
  const coming = new Set<Promise<void>>();
  const attempts = createTreeAttempts({
    carryOn: async (open, isRead) => {
      if (open.some(isStillHere)) return false;
      const going = goOn(open, isRead);
      coming.add(going);
      try {
        await going;
      } catch (error) {
        if (!isFencedError(error)) throw error;
        for (const record of open) ownership.forget(record);
      } finally {
        coming.delete(going);
      }
      return true;
    },
    giveUp: (tree, why) => abandoned.endAll(leftOf(tree), ownership, internals.foundBy, why),
    askStore: ([record]) => ledger.get((record as RunRecord).key, (record as RunRecord).runId),
    onAway: onStoreAway,
    everyMs: beatOf(network.getLeaseMillis()),
    logger,
  });

  /** Those that nobody has, and those that this process was given and never told of. */
  const claimAll = async (): Promise<readonly RunRecord[]> => {
    const isToLook = mayHaveMore;
    mayHaveMore = false;
    try {
      const strays = isToLook ? await ownership.strays() : [];
      return [...strays, ...(isStopped ? [] : await ownership.claim(AT_ONCE))];
    } catch (error) {
      lookForMore();
      lateAnswerTo(error)?.then(lookForMore, lookForMore);
      throw error;
    }
  };

  const look = async (): Promise<boolean> => {
    try {
      const claimed = await claimAll();
      // Held at once: from now on this process says that it is there.
      for (const record of claimed) ownership.hold(record, () => {});
      const trees = treesOf(claimed);
      if (trees.length > 0) suspects.mayBegin(false);
      await Promise.all(
        trees.map(async (records) => {
          const open = await take(records);
          if (open.length > 0) await attempts.begin(open);
        }),
      );
      // Else there may be more, and they come first.
      if (trees.length < AT_ONCE) suspects.mayBegin(true);
      hasFailed = false;
      return claimed.length > 0;
    } catch (error) {
      onStoreAway(error);
      return false;
    }
  };

  let looking: Promise<boolean> | undefined;
  const takeOver = (): Promise<boolean> => {
    looking ??= look().finally(() => {
      looking = undefined;
    });
    return looking;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookAgain = async (): Promise<void> => {
    const hasFound = await takeOver();
    if (isStopped) return;
    timer = setTimeout(lookAgain, hasFound ? 0 : pollMs);
    letGoOfTimer(timer);
  };
  let stopTaking = (): void => {};
  return {
    begin: () => {
      stopTaking = abandoned.carryOnWith(async () => {
        if (isStopped) return false;
        // One that is in the way of another run may be such a one.
        lookForMore();
        return takeOver();
      });
      void lookAgain();
    },
    stop: () => {
      isStopped = true;
      clearTimeout(timer);
      suspects.stop();
      stopSuspects();
    },
    settled: async () => {
      await looking;
      await Promise.allSettled(coming);
    },
    leave: () => {
      isLeaving = true;
      attempts.stop();
    },
    end: () => stopTaking(),
  };
}

const sumOf = (numbers: readonly number[]): number => numbers.reduce((sum, n) => sum + n, 0);

type Totals = { readonly usage: RunUsage | undefined; readonly begunRuns: number };

/** What the runs of a tree have used so far, each with those begun in it, `begunIn` of it alone. */
function totalsOf(tree: readonly Found[], begunIn: (found: Found) => number): Map<string, Totals> {
  const totals = new Map<string, { usage: RunUsage | undefined; begunRuns: number }>();
  const open = new Set(tree.map(({ meta }) => meta.runId));
  // Those that were begun in another one come after it.
  for (const found of [...tree].reverse()) {
    const { meta, work, ended, begunInEnded, record } = found;
    const { runId } = meta;
    const own = totals.get(runId) ?? { usage: undefined, begunRuns: 0 };
    totals.set(runId, own);
    if (work.usage) own.usage = mergeUsage(own.usage, work.usage);
    for (const { record } of ended.values()) {
      const { usage } = (record.result as RunResult | undefined)?.payload as RunEndUsage;
      if (usage) own.usage = mergeUsage(own.usage, usage);
    }
    own.begunRuns += begunInEnded + begunIn(found);
    const { parentRunId } = record;
    if (parentRunId === undefined || !open.has(parentRunId)) continue;
    const above = totals.get(parentRunId) ?? { usage: undefined, begunRuns: 0 };
    totals.set(parentRunId, above);
    if (own.usage) above.usage = mergeUsage(above.usage, own.usage);
    above.begunRuns += own.begunRuns;
  }
  return totals;
}

const treesOf = (records: readonly RunRecord[]): RunRecord[][] => {
  const trees = new Map<string, RunRecord[]>();
  for (const record of records) {
    const tree = trees.get(record.rootRunId);
    if (tree) tree.push(record);
    else trees.set(record.rootRunId, [record]);
  }
  return [...trees.values()];
};

/** What a run says of the runs that were begun in it. */
const startedIn = (log: readonly StoredEvent[]): ChildStartedEnvelope[] =>
  log.filter(
    (event): event is StoredEvent & ChildStartedEnvelope =>
      event.name === RunLifecycleEvent.childStarted,
  );
/** Of those that are a part of it. */
const childrenIn = (log: readonly StoredEvent[]): ChildStartedEnvelope[] =>
  startedIn(log).filter(({ payload }) => payload.detached !== true);

/** The detached runs that agents have begun in it: agents that are done, or are to begin them again. */
const detachedIn = (
  { log, isHandled }: EarlierWork,
  { by }: { readonly by: 'those done' | 'those at work' },
): ChildStartedEnvelope[] =>
  startedIn(log).filter(
    ({ meta, payload }) =>
      payload.detached === true &&
      isHandled(payload.agentId, meta.causationId as string) === (by === 'those done'),
  );

/** How a run ended, when the one it was begun in says so already. */
function endedAs({ work }: Found, runId: string): RunOutcome | undefined {
  const said = work.log.find(
    ({ name, payload }) =>
      name === RunLifecycleEvent.childEnded && (payload as RunMeta).runId === runId,
  );
  if (!said) return undefined;
  const { status, usage, error, result } = said.payload as ChildEndedPayload;
  const spent = usage && { usage };
  if (status === 'failed' && error) {
    return outcomeOf({ status, payload: { error, ...spent } });
  }
  if (status === 'cancelled') return { status, payload: { reason: 'requested', ...spent } };
  return {
    status: 'completed',
    payload: result
      ? { reason: 'terminal-event', event: result.name, ...spent }
      : { reason: 'settled', ...spent },
  };
}

/**
 * Whether no agent is told of the end of the run that `event` is about: `ctx.run` waits for it, or it
 * was in line for its conversation, and never began.
 */
const isUntold = ({ ended }: Found, tree: readonly Found[], { payload }: StoredEvent): boolean => {
  const { runId, detached, status } = payload as ChildEndedPayload;
  if (detached) return false;
  const open = tree.find(({ meta }) => meta.runId === runId);
  const record = ended.get(runId)?.record ?? open?.record;
  if (!record) return status === 'cancelled';
  return (record.data as RunData).begunBy?.isAwaited === true;
};

/** Whether `ctx.run` had begun the run of `data`, and who called that is done: nobody waits for it. */
const isUnwanted = ({ work }: Found, { begunBy }: RunData): boolean =>
  begunBy?.isAwaited === true &&
  begunBy.causationId !== undefined &&
  work.isHandled(begunBy.agentId, begunBy.causationId);

/** The event a run began with. One that was transient is not in the store. */
const startOf = ({ meta, data, work }: Found): Envelope => {
  const { eventId, name } = data.start;
  const stored = work.log.find((event) => event.meta.eventId === eventId);
  if (stored) return { name, meta: stored.meta, payload: stored.payload };
  return { name, meta: { ...ownMeta({ meta, data }), eventId }, payload: undefined };
};

const ownMeta = ({ meta, data }: Pick<Found, 'meta' | 'data'>) => ({
  ...meta,
  ...(data.principalId !== undefined && { principalId: data.principalId }),
});
