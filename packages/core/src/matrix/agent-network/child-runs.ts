import { Deferred, Effect, Exit } from 'effect';
import * as Duration from 'effect/Duration';
import type { CallScope } from '../call-scope.js';
import type { Principal } from '../principal.js';
import type { NetworkRunStart, RunTraceScope, TracedToolCall } from '../tracing/network-tracer.js';
import type { CallingTool, RawRun, RawStart } from '../validation.js';
import type { EventMeta } from './agent-network-event.js';
import type { AttachedAgent } from './attached-agent.js';
import type { ConfiguredChannel } from './channel.js';
import { newChildContext } from './child-context.js';
import { endedPayload } from './child-ended.js';
import { type DetachedOrigin, detachedLinkOf, namesOf } from './detached-runs.js';
import type { Difference, EarlierChild, EarlierInvocation, RunKind } from './earlier-invocation.js';
import type { Step } from './earlier-steps.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { OpenCalls } from './open-calls.js';
import { awaitTurn, type Place, placeCallsOf } from './place.js';
import type { PlaneInternals } from './plane-internals.js';
import { answerOf } from './run-answers.js';
import type { UnboundEvent } from './run-control.js';
import { DuplicateRunError, type EarlierRun } from './run-errors.js';
import {
  AgentAbortedError,
  type ChildEndedEnvelope,
  type ChildStartedEnvelope,
  type ChildStartedPayload,
  pickRunLimits,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { ChildRunOptions } from './run-options.js';
import { beginWork, finishWork, type RunInTree } from './run-records.js';
import type { CheckedRun, ClaimedRun } from './run-starter.js';
import type { Told } from './told.js';

/**
 * Runs begun in a run (`ctx.run`, `ctx.start`) and what links them to it: it ends them when it ends,
 * and is told when they are over.
 */

/** A run that agents began, or the end of one of theirs, and what it has from there. */
export type BegunRun = {
  /** The run that it is a part of; none for a detached one. */
  readonly parent?: RunInTree;
  /** Where the agent publishes that began it: agents that came with its tools do the same. */
  readonly publishesTo: readonly ConfiguredChannel[];
  /** The channels of the agents that a tool began it for; none for any other run. */
  readonly tasks: readonly ConfiguredChannel[];
  /** `ctx.run` waits for its answer. */
  readonly isAwaited?: boolean;
  /** Succeeds once the events of the run it was begun in say so: its own end comes after that. */
  readonly introduced: Effect.Effect<void>;
  /** What its tracer is told of where it was begun. */
  readonly trace: Pick<NetworkRunStart, 'parent' | 'detachedFrom'>;
  /** Of a detached one. */
  readonly origin?: DetachedOrigin;
  /** For the report of a detached one: where that was begun. */
  readonly reportTo?: DetachedOrigin;
  /**
   * Of a detached one that began here: whether the run it was begun in has said that there is such a
   * run. When another process has that by now, it does so when its agent has come to that again.
   */
  readonly isSaid?: () => boolean;
  /** Of a detached one that began here: whether another process has the run it was begun in. */
  readonly isOfLost?: () => boolean;
  /**
   * For the report of a detached one: rejects with `ConversationDeletedError` when there is no
   * conversation to report to any more. Called before the store is told of the report.
   */
  readonly assertWanted?: () => Promise<void>;
  readonly onConcluded?: () => void;
  readonly onDelivered?: () => void;
};

/** How a run ends that goes with the one it was begun in. */
export const PARENT_ENDED: RunOutcome = {
  status: 'cancelled',
  payload: { reason: 'parent-ended' },
};

/** A run as the one it was begun in holds on to it. */
export type ChildRun = BegunRun & {
  readonly meta: RunMeta;
  readonly parent: RunInTree;
  /** Called when it is over (`TrackedRun.awaitConcluded`), before anybody who waits for that. */
  readonly onConcluded: () => void;
  /** Called when its run-end event is on its way to every stream, or will never be. */
  readonly onDelivered: () => void;
  /** Tells an ending parent that it is over, if that is still in its queue. */
  readonly announceNow: () => void;
  /** Succeeds once the parent was told, and the run is traced to its end. */
  readonly settled: Effect.Effect<void>;
};

/**
 * Upper bound on what holds up the parent once a child is over: a tracer, the store's write of
 * `m4trix:child.ended`.
 */
const SETTLE_TIMEOUT = Duration.seconds(5);

/**
 * Upper bound on how long `m4trix:child.ended` waits for the child's run-end event to be on its way,
 * so that who streams both gets them in order. A stream nobody reads may hold it back for ever.
 */
const DELIVERY_TIMEOUT = Duration.seconds(2);

/** An invocation that can begin runs. */
export type Beginner = {
  readonly internals: PlaneInternals;
  readonly attached: AttachedAgent;
  readonly parent: RunInTree;
  /** The meta of the invocation's emits. */
  readonly emitMeta: EventMeta & { readonly depth: number };
  readonly principal: Principal | undefined;
  readonly scope: RunTraceScope;
  /** Its place among the agent's `concurrency(n)`, when that is limited. */
  readonly place: Place | undefined;
  /** What it is made in, and what it waits for there. */
  readonly invocation: CallScope;
  readonly openCalls: OpenCalls;
  /** What it has begun already, in a process that is gone; `undefined` when this is the first one. */
  readonly earlier: Pick<EarlierInvocation, 'begun'> | undefined;
  /** What it does with `event`: itself, or in the call of `tool`. */
  readonly stepOf: (event: Envelope, tool: TracedToolCall | undefined) => Step;
  /** See `createDifferenceLog`. */
  readonly tellDifference: (difference: Difference) => void;
  /** See `createDetachedKeys`; `undefined` where nobody would look for it. */
  readonly keyOf: (step: Step) => string | undefined;
  /** See `Told`; `undefined` where nobody would tell it again. */
  readonly told: Pick<Told, 'keep' | 'refused' | 'refusalOf'> | undefined;
  /** Told of every run that it begins, `by` the call of a tool or itself. */
  readonly onBegun: (run: ClaimedRun, by: string | undefined) => void;
  /** Told of one that does not begin, as the run in which it was to begin is over. */
  readonly onTooLate: () => void;
};

/** `ctx.run` and `ctx.start` of an invocation, before they are checked and typed. */
export function childRunsOf(beginner: Beginner): {
  readonly run: RawRun;
  readonly start: RawStart;
} {
  const { attached, place, parent, invocation, openCalls } = beginner;
  const { starter } = attached;
  const run: RawRun = async (event, options, within = invocation, tool) => {
    // Too late for one, whatever it is like.
    if (parent.run.outcome || within.isStopped()) {
      return openCalls.settle(Effect.never, within, tool?.call);
    }
    // Ends the run with what it is made in.
    const cut = new AbortController();
    const checked = check(beginner, 'ctx.run', event, options, tool, cut.signal);
    const stored = begunBefore(beginner, checked, tool?.call, 'run');
    const refusal = stored ? undefined : refusedBefore(beginner, checked, tool?.call);
    // An answer that is never stored may have come and gone: the work is done once more.
    const isLost = [options.until].flat().some(({ name }) => beginner.internals.isTransient(name));
    const work = Effect.gen(function* () {
      const how = { isAwaited: true, by: tool?.call };
      const link: LinkTo = (claimed) => childLinkOf(beginner, checked, how, claimed);
      if (refusal) return yield* Effect.fail(refusal);
      const child =
        stored?.start && !isLost
          ? starter.rejoin(earlierRunOf(stored, stored.start), checked)
          : yield* beginRun(beginner, checked, link, (begun) => begun);
      const endWait = (within.placed ?? place)?.wait();
      const answer = yield* Effect.exit(
        Effect.tryPromise({
          // Aborted when nobody waits for it any more.
          try: (signal) => answerOf(child, options.until, 'ctx.run', signal),
          catch: (error) => error,
        }),
      );
      if (endWait) yield* awaitTurn(endWait);
      return yield* answer;
    });
    const stopListening = within.onStop(() => cut.abort());
    return openCalls.settle(
      work.pipe(
        noteRefusal(beginner, checked, tool?.call),
        Effect.ensuring(Effect.sync(stopListening)),
      ),
      within,
      tool?.call,
    );
  };
  if (place) placeCallsOf(run, place);
  return {
    run,
    start: async (event, options, tool) => {
      const by = tool?.call;
      if (parent.run.outcome) return openCalls.settle(Effect.never, invocation, by);
      const isDetached = options?.detached === true;
      let checked = check(beginner, 'ctx.start', event, options, tool);
      const stored = begunBefore(beginner, checked, by, isDetached ? 'detached' : 'start');
      const refusal = stored ? undefined : refusedBefore(beginner, checked, by);
      // It was in line for its conversation, and never began: now it is to be the run it was said to be.
      const said = stored && !stored.start ? stored.started.payload : undefined;
      if (said) checked = check(beginner, 'ctx.start', event, options, tool, undefined, said);
      const idempotencyKey = isDetached
        ? beginner.keyOf(beginner.stepOf(checked.event, by))
        : undefined;
      const publishesTo = channelsOf(attached, parent.run);
      const link: LinkTo = (claimed) =>
        isDetached
          ? detachedLinkOf(beginner, checked, by, publishesTo)
          : childLinkOf(beginner, checked, { isAwaited: false, by }, claimed);
      let isBegun = false;
      /** The agent has time to ask until it is done, unless one is told of its end anyway. */
      const holdOn = ({ askers }: Pick<ClaimedRun, 'askers'>): void => {
        isBegun = true;
        if (isTold(beginner)) askers.asked();
        else if (!invocation.isOver()) invocation.onStop(askers.hold());
      };
      const rejoin = (earlier: EarlierRun) => {
        const first = starter.rejoin(earlier, checked);
        isBegun = true;
        if (first.run) holdOn(first.run);
        return first.follow({ isDuplicate: false });
      };
      const work = Effect.gen(function* () {
        if (refusal) return yield* Effect.fail(refusal);
        if (stored?.start) return yield* rejoin(earlierRunOf(stored, stored.start));
        const handle = yield* beginRun(
          beginner,
          { ...checked, idempotencyKey },
          link,
          (child) => {
            holdOn(child);
            return child.follow();
          },
          { isSaid: said !== undefined },
        );
        return yield* Effect.catch(handle, (refusal) => {
          if (idempotencyKey === undefined || !(refusal instanceof DuplicateRunError)) {
            return Effect.fail(refusal);
          }
          // Its process was gone before it could say that it had begun this run.
          const { earlier } = refusal;
          const { started } = detachedLinkOf(
            beginner,
            { ...checked, meta: { runId: earlier.runId, contextId: earlier.contextId } },
            by,
            publishesTo,
          );
          for (const { run } of andThoseAbove(parent)) run.begunRuns++;
          const { internals } = beginner;
          internals.enqueue(parent.run, internals.tellRun(started, { toAgents: false }));
          return rejoin(earlier);
        });
      }).pipe(noteRefusal(beginner, checked, by));
      // A detached one goes on whatever becomes of the agent, so that has to know.
      return openCalls.settle(work, invocation, by, () => isDetached && isBegun);
    },
  };
}

/**
 * Where `agent` publishes in `run`: on its own channels or, for one that came with a tool, on those of
 * the agent that this works for.
 */
export const channelsOf = (
  { publishesTo }: AttachedAgent,
  run: RunInTree['run'],
): readonly ConfiguredChannel[] => publishesTo ?? run.begunAs?.publishesTo ?? [];

/**
 * Whether an agent is told in the run when one that was begun in it is over. Those that came with a
 * tool hear only of the runs that go on where they are at work.
 */
export const isTold = ({
  internals,
  parent: { run },
}: Pick<Beginner, 'internals' | 'parent'>): boolean =>
  internals.isListenedTo(RunLifecycleEvent.childEnded, namesOf(run.begunAs?.tasks));

/** The run that the invocation had begun with that event before its process was gone. */
function begunBefore(
  { earlier, stepOf, tellDifference }: Beginner,
  { event }: CheckedRun,
  tool: TracedToolCall | undefined,
  kind: RunKind,
): EarlierChild | undefined {
  const found = earlier?.begun(stepOf(event, tool), kind);
  if (found?.isOther) tellDifference({ did: 'began a run with', name: event.name, isNew: false });
  return found?.it;
}

type Beginning = Parameters<Told['refusalOf']>[0];
const beginningOf = (
  { event, meta: { contextId } }: CheckedRun,
  tool: TracedToolCall | undefined,
): Beginning => ({
  event: event.name,
  ...(tool && { toolCallId: tool.toolCallId }),
  contextId,
});

/** Why the run did not begin when the invocation came to it before its process was gone. */
const refusedBefore = (
  { told }: Beginner,
  checked: CheckedRun,
  tool: TracedToolCall | undefined,
): Error | undefined => told?.refusalOf(beginningOf(checked, tool));

/** Has it be known that a run did not begin, if `begin` fails with that. */
const noteRefusal =
  ({ told }: Beginner, checked: CheckedRun, tool: TracedToolCall | undefined) =>
  <A>(begin: Effect.Effect<A, unknown>): Effect.Effect<A, unknown> =>
    Effect.tapError(begin, (error) =>
      Effect.sync(() => told?.refused(beginningOf(checked, tool), error)),
    );

const earlierRunOf = (
  { started: { payload } }: EarlierChild,
  { eventId }: NonNullable<EarlierChild['start']>,
): EarlierRun => ({ runId: payload.runId, contextId: payload.contextId, startId: eventId });

/** What an agent gets that began a run too late. */
const abortedBy = ({ run }: RunInTree): AgentAbortedError =>
  new AgentAbortedError(run.outcome?.status ?? 'cancelled');

/**
 * `options` over what holds for `run`, in which a run is begun with them: its limits and its
 * `maxDuration`. Its `maxDepth` even over them, as the depth of what the new run does goes on from
 * its own. Its `idleTimeout` is about what comes into it from outside: the new run has the app's.
 */
function withThoseOf(
  { limits, maxDuration }: RunInTree['run'],
  options: ChildRunOptions | undefined,
  caller: string,
): ChildRunOptions {
  const own = pickRunLimits(options, caller);
  return {
    ...options,
    ...limits,
    ...own,
    maxDepth: Math.min(own.maxDepth ?? limits.maxDepth, limits.maxDepth),
    maxDuration: options?.maxDuration ?? maxDuration,
  };
}

/** Throws for what cannot be begun. Called at once, so the event is taken as it is now. */
function check(
  { internals, attached, parent, emitMeta, principal }: Beginner,
  caller: string,
  event: UnboundEvent,
  options: ChildRunOptions | undefined,
  tool: CallingTool | undefined,
  within?: AbortSignal,
  /** The ids it is to have, when it was made before. */
  ids?: RunMeta,
): CheckedRun {
  const { agentId, depth, causationId } = emitMeta;
  const isDetached = options?.detached === true;
  if (isDetached) assertDetachable(internals, caller);
  return attached.starter.check({
    caller,
    event,
    options: {
      ...(isDetached ? options : withThoseOf(parent.run, options, caller)),
      contextId:
        options?.contextId ?? newChildContext(parent.meta.contextId, tool?.call.toolCallId),
      principal,
      ...(ids && { runId: ids.runId, contextId: ids.contextId }),
    },
    made: { runId: options?.runId === undefined, contextId: options?.contextId === undefined },
    to: internals.tasksOf(tool?.agents ?? [], event.name),
    begunBy: {
      meta: { agentId, depth, ...(causationId !== undefined && { causationId }) },
      prepare: (envelope) => internals.payloads.prepareEmit(envelope, attached),
      within,
      isDetached,
      kept: parent.run.owner?.kept,
    },
  });
}

function assertDetachable({ isApp }: PlaneInternals, caller: string): void {
  if (caller === 'ctx.run') {
    throw new Error(
      'ctx.run: a run that somebody waits for is not detached. Begin it with ' +
        'ctx.start(event, { detached: true }), and listen to ChildRunEnded to be told of its end',
    );
  }
  if (isApp) return;
  throw new Error(
    `${caller}: a detached run goes on after the request it was begun in, so it needs a network that ` +
      'is started: const app = await network.start(), and app.expose(...) in place of ' +
      'network.expose(...)',
  );
}

/** The run `first`, the one that was begun in, and so on up to the outermost. */
function* andThoseAbove(first: RunInTree): Generator<RunInTree> {
  for (let run: RunInTree | undefined = first; run; run = run.run.parent) yield run;
}

/** What ties a run to the one it is begun in, once it is claimed. */
export type Link = {
  readonly begun: BegunRun;
  /** What the run it is begun in says of it. */
  readonly started: ChildStartedEnvelope;
  /** Called as soon as there is such a run. */
  readonly hold: () => void;
  /** That has been said, so its own events can follow. Or it never will be. */
  readonly introduced: () => void;
  /** Its trace has come to its end, too. */
  readonly onCarriedOut: () => void;
};
type LinkTo = (claimed: () => ClaimedRun) => Link;

type HowBegun = {
  /** By `ctx.run`, which waits for its answer. */
  readonly isAwaited: boolean;
  /** The call of the tool that begins it; none when the agent itself does. */
  readonly by: TracedToolCall | undefined;
};

/**
 * Begins a run in the parent's, in order with the invocation's emits, and succeeds with what `use`
 * makes of it before anything happened in it. Fails, beginning nothing, when its id is in use, its
 * conversation is busy (and it must not wait for that) or the parent is over. Begins nothing either
 * when it is one too many (`maxRuns`): that ends the run whose limit it is, and with it the
 * invocation that waits for this.
 */
function beginRun<A>(
  beginner: Beginner,
  checked: CheckedRun,
  linkTo: LinkTo,
  use: (claimed: ClaimedRun) => A,
  /** `isSaid`: the events of the parent say already that there is such a run. */
  { isSaid = false } = {},
): Effect.Effect<A, unknown> {
  const { internals, attached, parent } = beginner;
  const { starter } = attached;
  return Effect.suspend(() => {
    const begun = Deferred.makeUnsafe<A, unknown>();
    const begin = Effect.suspend(() => {
      if (parent.run.outcome) {
        beginner.onTooLate();
        return Deferred.fail(begun, abortedBy(parent));
      }
      const line = [...andThoseAbove(parent)];
      const full = line.filter(({ run }) => run.begunRuns >= run.limits.maxRuns);
      for (const { meta, run } of full) {
        // Each in its own queue: behind what its agents emitted, and never waiting for itself.
        internals.enqueue(run, internals.failOnLimit(meta, 'runs', attached.agentId));
      }
      if (full.length > 0) return Effect.void;
      const link = linkTo(() => claimed);
      let claimed: ClaimedRun;
      try {
        claimed = starter.claim(checked, link.begun);
      } catch (error) {
        return Deferred.fail(begun, error);
      }
      for (const { run } of line) run.begunRuns++;
      link.hold();
      beginner.onBegun(claimed, link.started.meta.toolCallId);
      // Whoever has it is told by it when it is refused.
      Deferred.doneUnsafe(begun, Exit.succeed(use(claimed)));
      const carryOut = Effect.sync(() =>
        starter.fork(Effect.ensuring(claimed.carryOut, Effect.sync(link.onCarriedOut))),
      );
      // Said first: who reads the parent's events knows the run before the first of its events.
      const introduce = isSaid ? Effect.void : internals.tellRun(link.started, { toAgents: false });
      // Of one that others may have to carry on, only once they would find it.
      if (!claimed.mayBeRefused && !internals.notes.areKept(parent.run)) {
        return introduce.pipe(
          Effect.ensuring(Effect.sync(link.introduced)),
          Effect.ensuring(carryOut),
        );
      }
      // Only once it is sure that there is such a run. It is not told of itself before that.
      return Effect.andThen(
        carryOut,
        Effect.matchEffect(claimed.run.accepted, {
          onFailure: () =>
            Effect.sync(() => {
              for (const { run } of line) run.begunRuns--;
            }),
          onSuccess: () => introduce,
        }),
      ).pipe(Effect.ensuring(Effect.sync(link.introduced)));
    });
    beginner.told?.keep();
    return internals.enqueue(parent.run, Effect.asVoid(begin))
      ? Deferred.await(begun)
      : Effect.fail(abortedBy(parent));
  });
}

/** What ties a child run to its parent, which holds on to it. */
function childLinkOf(
  { internals, attached, parent, emitMeta, scope }: Beginner,
  { meta, event, to }: CheckedRun,
  { isAwaited, by }: HowBegun,
  claimed: () => ClaimedRun,
): Link {
  const { agentId } = attached;
  const { agentId: _agent, ...parentMeta } = emitMeta;
  return linkChild(
    {
      internals,
      parent,
      started: childStarted(
        { ...parentMeta, ...(by && { toolCallId: by.toolCallId }) },
        { ...meta, event: event.name, agentId },
      ),
      isAwaited,
      by,
      publishesTo: channelsOf(attached, parent.run),
      tasks: to,
      scope,
    },
    claimed,
  );
}

/** What a run says of one that is begun in it. `meta`: that of what the agent emits. */
export const childStarted = (
  meta: EventMeta,
  payload: ChildStartedPayload,
): ChildStartedEnvelope => ({
  name: RunLifecycleEvent.childStarted,
  meta: { ...meta, eventId: crypto.randomUUID() },
  payload,
});

/**
 * What a run says of the end of the one that it said `started` of. With its `answer`, for agents (see
 * `triggerOf`).
 */
export function childEnded(
  { meta, payload }: ChildStartedEnvelope,
  outcome: RunOutcome,
  answer: Envelope | undefined,
  payloads: PlaneInternals['payloads'],
): ChildEndedEnvelope {
  const { eventId: startedId, toolCallId: _call, ts: _ts, depth = 1, ...parentMeta } = meta;
  return {
    name: RunLifecycleEvent.childEnded,
    meta: {
      ...parentMeta,
      causationId: startedId as string,
      // That of the event the agent was handling: an agent that begins the next run whenever one
      // is over gets no deeper. What never comes to an end that way ends at `maxRuns`.
      depth: depth - 1,
      eventId: crypto.randomUUID(),
    },
    payload: endedPayload(payload, outcome, answer, payloads),
  };
}

/** A run that is begun in `parent`, or was begun in it when that was in another process. */
export type ChildFacts = {
  readonly internals: PlaneInternals;
  readonly parent: RunInTree;
  readonly started: ChildStartedEnvelope;
  /** By `ctx.run`, which waits for its answer. */
  readonly isAwaited: boolean;
  /** The call of the tool that has begun it; none when the agent itself did. */
  readonly by: TracedToolCall | undefined;
  /** See `BegunRun`. */
  readonly publishesTo: readonly ConfiguredChannel[];
  readonly tasks: readonly ConfiguredChannel[];
  /** Where its tracer is to look for the invocation that it was begun in. */
  readonly scope: RunTraceScope;
};

/** Ties a child run to its parent. */
export function linkChild(
  { internals, parent, started, isAwaited, by, publishesTo, tasks, scope }: ChildFacts,
  claimed: () => ClaimedRun,
): Link {
  const { runId, contextId, agentId } = started.payload;
  const meta: RunMeta = { runId, contextId };
  const introduced = Deferred.makeUnsafe<void>();
  const delivered = Deferred.makeUnsafe<void>();
  const announced = Deferred.makeUnsafe<void>();
  const traced = Deferred.makeUnsafe<void>();
  const settled = Deferred.makeUnsafe<void>();
  const done = (deferred: Deferred.Deferred<void>) => (): void => {
    Deferred.doneUnsafe(deferred, Exit.void);
  };

  let isConcluded = false;
  let isAnnouncing = false;
  const announce = Effect.suspend(() => {
    // Queued in the parent's outbox and, once that ends, carried out at once: whichever is first.
    if (isAnnouncing) return Effect.void;
    isAnnouncing = true;
    const outcome = claimed().run.outcome() as RunOutcome;
    const ended = childEnded(started, outcome, claimed().answer(), internals.payloads);
    // Who waits for the run is told by `ctx.run` itself.
    const isForAgents = !isAwaited && isTold({ internals, parent });
    return Deferred.await(delivered).pipe(
      Effect.timeoutOption(DELIVERY_TIMEOUT),
      Effect.andThen(
        Effect.suspend(() =>
          // Not after the parent's own run-end event: it did not wait that long (see `settle`).
          !parent.run.outcome || parent.run.children.has(child)
            ? internals.tellRun(ended, { toAgents: isForAgents })
            : Effect.void,
        ),
      ),
      Effect.ensuring(Effect.sync(done(announced))),
    );
  });

  const child: ChildRun = {
    meta,
    parent,
    trace: { parent: { runId: parent.meta.runId, agentId, ...(by && { tool: by }), scope } },
    publishesTo,
    tasks,
    isAwaited,
    introduced: Deferred.await(introduced),
    onConcluded: () => {
      if (isConcluded) return;
      isConcluded = true;
      // In order with what the agent emits next: it may have waited for the run.
      if (parent.run.outcome || !internals.enqueue(parent.run, announce)) Effect.runFork(announce);
    },
    onDelivered: done(delivered),
    announceNow: () => {
      if (isConcluded) Effect.runFork(announce);
    },
    settled: Deferred.await(settled),
  };

  /**
   * Settles once the run is over: soon after, however long its tracer or the store may take. A
   * parent that ends meanwhile does not wait for longer. One that goes on is still told then, and
   * does not come to its end before that: an agent may listen to it.
   */
  const settle = Effect.gen(function* () {
    const { run } = claimed();
    yield* run.awaitConcluded;
    // One that was refused is no run: the parent never hears of it.
    const isRun = Exit.isSuccess(yield* Effect.exit(run.accepted));
    if (isRun) {
      yield* Effect.andThen(Deferred.await(announced), Deferred.await(traced)).pipe(
        Effect.timeoutOption(SETTLE_TIMEOUT),
      );
    }
    parent.run.children.delete(child);
    done(settled)();
    if (isRun) yield* Deferred.await(announced);
    yield* finishWork(parent.run);
  });

  return {
    begun: child,
    started,
    /** Makes the parent wait for it: idle time does not pass, and its end ends the run. */
    hold: (): void => {
      parent.run.children.add(child);
      beginWork(parent.run);
      // On its own: it has to come to its end even when the plane's agents are stopped.
      Effect.runFork(settle);
    },
    introduced: done(introduced),
    onCarriedOut: done(traced),
  };
}

/**
 * Ends the runs begun in `run`, which has just ended, with `end`. Succeeds once every one is over
 * and `run` was told so.
 */
export function endChildren(
  run: RunInTree['run'],
  end: (child: RunMeta) => Effect.Effect<unknown>,
): Effect.Effect<Effect.Effect<void>> {
  const children = [...run.children];
  if (children.length === 0) return Effect.succeed(Effect.void);
  return Effect.forEach(children, (child) =>
    Effect.andThen(end(child.meta), Effect.sync(child.announceNow)),
  ).pipe(
    Effect.as(
      Effect.forEach(children, (child) => child.settled, {
        concurrency: 'unbounded',
        discard: true,
      }),
    ),
  );
}
