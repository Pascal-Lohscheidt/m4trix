import { Deferred, Effect, Exit } from 'effect';
import * as Duration from 'effect/Duration';
import type { CallScope } from '../call-scope.js';
import type { Principal } from '../principal.js';
import type { RunTraceScope, TracedToolCall } from '../tracing/network-tracer.js';
import type { CallingTool, RawRun, RawStart } from '../validation.js';
import type { EventMeta } from './agent-network-event.js';
import type { AttachedAgent } from './attached-agent.js';
import type { ConfiguredChannel } from './channel.js';
import { newChildContext } from './child-context.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { OpenCalls } from './open-calls.js';
import { awaitTurn, type Place, placeCallsOf } from './place.js';
import type { PlaneInternals } from './plane-internals.js';
import type { UnboundEvent } from './run-control.js';
import {
  AgentAbortedError,
  type ChildEndedEnvelope,
  type ChildEndedPayload,
  type ChildStartedEnvelope,
  type ChildStartedPayload,
  pickRunLimits,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { ChildRunOptions } from './run-options.js';
import { beginWork, finishWork, type RunInTree } from './run-records.js';
import { answerOf, type CheckedRun, type ClaimedRun } from './run-starter.js';

/**
 * Runs begun in a run (`ctx.run`, `ctx.start`) and what links them to it: it ends them when it ends,
 * and is told when they are over.
 */

/** A run as the one it was begun in holds on to it. */
export type ChildRun = {
  readonly meta: RunMeta;
  readonly parent: RunInTree;
  /** The agent that began it, and the trace scope of its invocation. */
  readonly agentId: string;
  readonly scope: RunTraceScope;
  /** The call that it was begun by, if one of that agent's tools did. */
  readonly tool: TracedToolCall | undefined;
  /** Where that agent publishes: agents that came with its tools do the same. */
  readonly publishesTo: readonly ConfiguredChannel[];
  /** The channels of the agents that a tool began it for; none for any other run. */
  readonly tasks: readonly ConfiguredChannel[];
  /** Succeeds once the parent's events say that it began: its own end comes after that. */
  readonly introduced: Effect.Effect<void>;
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

/** The answers of runs that are over, by the payload of the `m4trix:child.ended` that names them. */
const answers = new WeakMap<object, Envelope>();

/**
 * `envelope` as the logic of an agent gets it: with the answer of a run that is over. Everything
 * else (mailboxes, stores, streams, traces) only holds which event that was, as it may have been
 * published where nobody who sees the parent's events was meant to look.
 */
export function triggerOf(envelope: Envelope): Envelope {
  const answer = answers.get(envelope.payload as object);
  if (!answer) return envelope;
  return { ...envelope, payload: { ...(envelope.payload as ChildEndedPayload), result: answer } };
}

/** An invocation that can begin runs. */
type Beginner = {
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
};

/** `ctx.run` and `ctx.start` of an invocation, before they are checked and typed. */
export function childRunsOf(beginner: Beginner): {
  readonly run: RawRun;
  readonly start: RawStart;
} {
  const { internals, place, parent, invocation, openCalls } = beginner;
  const run: RawRun = async (event, options, within = invocation, tool) => {
    // Too late for one, whatever it is like.
    if (parent.run.outcome || within.isStopped()) return openCalls.settle(Effect.never, within);
    // Ends the run with what it is made in.
    const cut = new AbortController();
    const checked = check(beginner, 'ctx.run', event, options, tool, cut.signal);
    const work = Effect.gen(function* () {
      const how = { isAwaited: true, by: tool?.call };
      const child = yield* beginRun(beginner, checked, how, (begun) => begun);
      const endWait = (within.placed ?? place)?.wait();
      const answer = yield* Effect.exit(
        Effect.tryPromise({
          try: () => answerOf(child, options.until, 'ctx.run'),
          catch: (error) => error,
        }),
      );
      if (endWait) yield* awaitTurn(endWait);
      return yield* answer;
    });
    const stopListening = within.onStop(() => cut.abort());
    return openCalls.settle(Effect.ensuring(work, Effect.sync(stopListening)), within);
  };
  if (place) placeCallsOf(run, place);
  return {
    run,
    start: async (event, options, tool) => {
      if (parent.run.outcome) return openCalls.settle(Effect.never, invocation);
      const checked = check(beginner, 'ctx.start', event, options, tool);
      const work = Effect.gen(function* () {
        const how = { isAwaited: false, by: tool?.call };
        const { handle, accepted } = yield* beginRun(beginner, checked, how, (child) => {
          // The agent has time to ask until it is done, unless one is told of its end anyway.
          if (internals.isListenedTo(RunLifecycleEvent.childEnded)) child.askers.asked();
          else if (!invocation.isOver()) invocation.onStop(child.askers.hold());
          return { handle: child.follow(), accepted: child.run.accepted };
        });
        yield* accepted;
        return handle;
      });
      return openCalls.settle(work, invocation);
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
): readonly ConfiguredChannel[] => publishesTo ?? run.asChild?.publishesTo ?? [];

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
): CheckedRun {
  const { agent, depth, causationId } = emitMeta;
  return attached.starter.check({
    caller,
    event,
    options: {
      ...withThoseOf(parent.run, options, caller),
      contextId:
        options?.contextId ?? newChildContext(parent.meta.contextId, tool?.call.toolCallId),
      principal,
    },
    made: { runId: options?.runId === undefined, contextId: options?.contextId === undefined },
    to: internals.tasksOf(tool?.agents ?? [], event.name),
    begunBy: {
      meta: { agent, depth, ...(causationId !== undefined && { causationId }) },
      prepare: (envelope) => internals.payloads.prepareEmit(envelope, attached),
      within,
    },
  });
}

/** The run `first`, the one that was begun in, and so on up to the outermost. */
function* andThoseAbove(first: RunInTree): Generator<RunInTree> {
  for (let run: RunInTree | undefined = first; run; run = run.run.parent) yield run;
}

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
  how: HowBegun,
  use: (claimed: ClaimedRun) => A,
): Effect.Effect<A, unknown> {
  const { internals, attached, parent } = beginner;
  const { starter } = attached;
  return Effect.suspend(() => {
    const begun = Deferred.makeUnsafe<A, unknown>();
    const begin = Effect.suspend(() => {
      if (parent.run.outcome) return Deferred.fail(begun, abortedBy(parent));
      const line = [...andThoseAbove(parent)];
      const full = line.filter(({ run }) => run.begunRuns >= run.limits.maxRuns);
      for (const { meta, run } of full) {
        // Each in its own queue: behind what its agents emitted, and never waiting for itself.
        internals.enqueue(run, internals.failOnLimit(meta, 'runs', attached.agentId));
      }
      if (full.length > 0) return Effect.void;
      const link = linkOf(beginner, checked, how, () => claimed);
      let claimed: ClaimedRun;
      try {
        claimed = starter.claim(checked, link.child);
      } catch (error) {
        return Deferred.fail(begun, error);
      }
      for (const { run } of line) run.begunRuns++;
      link.hold();
      const used = use(claimed);
      // Said first: who reads the parent's events knows the run before the first of its events.
      const introduce = Effect.suspend(() => {
        Deferred.doneUnsafe(begun, Exit.succeed(used));
        return internals.tellRun(link.started, { toAgents: false });
      }).pipe(Effect.ensuring(Effect.sync(link.introduced)));
      if (!claimed.mayBeRefused) return Effect.ensuring(introduce, Effect.sync(link.carryOut));
      // Only once it is sure that there is such a run. It is not told of itself before that.
      link.carryOut();
      return Effect.matchEffect(claimed.run.accepted, {
        onFailure: (refusal) => {
          for (const { run } of line) run.begunRuns--;
          return Deferred.fail(begun, refusal);
        },
        onSuccess: () => introduce,
      });
    });
    return internals.enqueue(parent.run, Effect.asVoid(begin))
      ? Deferred.await(begun)
      : Effect.fail(abortedBy(parent));
  });
}

/** What ties the run `checked` to its parent, once it is `claimed`. */
function linkOf(
  { internals, attached, parent, emitMeta, scope }: Beginner,
  { meta, event, to }: CheckedRun,
  { isAwaited, by }: HowBegun,
  claimed: () => ClaimedRun,
) {
  const { starter, agentId } = attached;
  const { agent: _agent, ...parentMeta } = emitMeta;
  const about: ChildStartedPayload = { ...meta, event: event.name, agent: agentId };
  const started: ChildStartedEnvelope = {
    name: RunLifecycleEvent.childStarted,
    meta: { ...parentMeta, eventId: crypto.randomUUID() },
    payload: about,
  };
  const introduced = Deferred.makeUnsafe<void>();
  const delivered = Deferred.makeUnsafe<void>();
  const announced = Deferred.makeUnsafe<void>();
  const traced = Deferred.makeUnsafe<void>();
  const settled = Deferred.makeUnsafe<void>();
  const done = (deferred: Deferred.Deferred<void>) => (): void => {
    Deferred.doneUnsafe(deferred, Exit.void);
  };

  const endedEnvelope = (): ChildEndedEnvelope => {
    const outcome = claimed().run.outcome() as RunOutcome;
    const answer = claimed().answer();
    const { usage } = outcome.payload;
    const payload: ChildEndedPayload = {
      ...about,
      status: outcome.status,
      ...(usage && { usage }),
      ...(outcome.status === 'failed' && { error: outcome.payload.error }),
      // Stamped when it was published.
      ...(answer && {
        result: { name: answer.name, meta: { eventId: answer.meta.eventId as string } },
      }),
    };
    if (answer) answers.set(payload, internals.payloads.wire(answer));
    return {
      name: RunLifecycleEvent.childEnded,
      meta: {
        ...parentMeta,
        causationId: started.meta.eventId,
        // That of the event the agent was handling: an agent that begins the next run whenever one
        // is over gets no deeper. What never comes to an end that way ends at `maxRuns`.
        depth: parentMeta.depth - 1,
        eventId: crypto.randomUUID(),
      },
      payload,
    };
  };

  let isConcluded = false;
  let isAnnouncing = false;
  const announce = Effect.suspend(() => {
    // Queued in the parent's outbox and, once that ends, carried out at once: whichever is first.
    if (isAnnouncing) return Effect.void;
    isAnnouncing = true;
    const ended = endedEnvelope();
    // Who waits for the run is told by `ctx.run` itself.
    const isForAgents = !isAwaited && internals.isListenedTo(ended.name);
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
    agentId,
    scope,
    tool: by,
    publishesTo: channelsOf(attached, parent.run),
    tasks: to,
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
   * parent that goes on is still told then, if later.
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
    yield* finishWork(parent.run);
    parent.run.children.delete(child);
    done(settled)();
  });

  return {
    child,
    started,
    /** Makes the parent wait for it: idle time does not pass, and its end ends the run. */
    hold: (): void => {
      parent.run.children.add(child);
      beginWork(parent.run);
      // On its own: it has to come to its end even when the plane's agents are stopped.
      Effect.runFork(settle);
    },
    carryOut: (): void => {
      starter.fork(Effect.ensuring(claimed().carryOut, Effect.sync(done(traced))));
    },
    /** The parent's events say that it began: who reads those knows it, so its own can follow. */
    introduced: done(introduced),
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
