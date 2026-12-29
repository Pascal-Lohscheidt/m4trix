import { Cause, Clock, Deferred, Effect, Exit, Result } from 'effect';
import { type CallScope, createCallScope } from '../call-scope.js';
import { createFoldReader } from '../context/fold-reader.js';
import { type OpenInbox, takesOnly, type Wants, wantsOnly } from '../inbox.js';
import { linkedTo } from '../invocation-link.js';
import { createOnce, type Once } from '../once.js';
import type { Principal } from '../principal.js';
import { inSpan } from '../spans.js';
import {
  type NetworkTraceStatus,
  type TracedToolCall,
  traceUntil,
} from '../tracing/network-tracer.js';
import type { ReportDetails, UsageReport } from '../usage.js';
import { EmitValidationError, handled } from '../validation.js';
import type { EventMeta } from './agent-network-event.js';
import { askInRun } from './asks.js';
import type { AttachedAgent } from './attached-agent.js';
import { type ConfiguredChannel, channelAcceptsEvent } from './channel.js';
import { triggerOf } from './child-ended.js';
import { channelsOf, childRunsOf, PARENT_ENDED } from './child-runs.js';
import { createDetachedKeys } from './detached-runs.js';
import { answersIn, readPatiently } from './earlier-asks.js';
import { createDifferenceLog, createEarlierInvocation } from './earlier-invocation.js';
import type { Step } from './earlier-steps.js';
import type { Envelope } from './envelope.js';
import { payloadForSpan } from './event-payloads.js';
import type { EventPlane } from './event-plane.js';
import { isAbortOf, logFailure } from './failure-log.js';
import { isNotable, reasonToLeave, returnedInTime, untilNoted } from './handover.js';
import { type HistoryScope, readRunBeside, storeKeyOf } from './history.js';
import { createKeptCalls } from './kept-calls.js';
import { finishedInTime, finishOf, takesLastWords } from './last-words.js';
import {
  type MailboxEntry,
  returnToMailbox,
  type Turn,
  takeFromMailbox,
  waitingInMailbox,
} from './mailboxes.js';
import { createOpenCalls, type OpenCalls } from './open-calls.js';
import { type Place, withPlace } from './place.js';
import type { PlaneInternals } from './plane-internals.js';
import {
  type AskOptions,
  AskTimeoutError,
  type AwaitedEvents,
  awaitedNames,
  awaitedResult,
} from './replies.js';
import {
  AgentAbortedError,
  agentFailureOutcome,
  outcomeTraceStatus,
  type RunOutcome,
} from './run-lifecycle.js';
import { foldReadReporter } from './run-metrics.js';
import type { RunRecord } from './run-records.js';
import type { ClaimedRun } from './run-starter.js';
import { spendingIn } from './spent.js';
import { createNames } from './step-names.js';
import { LONG_WAIT } from './stuck-wait.js';
import { isSureOf } from './sure-of-run.js';
import { createTold } from './told.js';

type InvocationResult =
  | { readonly _tag: 'returned' }
  | { readonly _tag: 'threw'; readonly error: unknown }
  | { readonly _tag: 'aborted'; readonly outcome: RunOutcome };

/**
 * Handles one mailbox entry: invokes the agent with the envelope as `triggerEvent` (within the
 * agent's concurrency cap), traces it, and applies the failure policy. The invocation races the
 * end of its run: when the run ends first it is interrupted, which aborts the agent's `signal`. If the
 * run was cancelled, the entry is handled once the agent has said its last words.
 */
export function handleEntry(
  plane: EventPlane,
  internals: PlaneInternals,
  attached: AttachedAgent,
  run: RunRecord,
  entry: MailboxEntry,
  turn?: Turn,
): Effect.Effect<void> {
  const { agent, agentId, tracer: networkTracer, layers } = attached;
  const publishesTo = channelsOf(attached, run);
  const { envelope, channel } = entry;
  const meta = envelope.meta;
  const runEnded = (): boolean => run.outcome !== undefined;
  // Everything an invocation publishes goes through its run's outbox, in call order.
  const enqueue = (effect: Effect.Effect<void>): void => {
    internals.enqueue(run, effect);
  };
  // The agent's durable emits in the run, and the events it took, that are neither stored nor dropped
  // yet: what it reads waits for them (read-your-writes), each read for the ones emitted before it.
  // Also for those of its last invocation, which may have returned before they were stored.
  const unstored = run.storing.get(agentId) ?? new Set<Promise<void>>();
  run.storing.set(agentId, unstored);
  // Set once one of its emits was dropped instead of stored: no later read can include it.
  let lostEmit = false;
  /** The same for whatever else it did, when its run was handed over: it is not done then. */
  let isCutShort = false;
  // Emits that reach the outbox after the run ended are dropped on purpose, but for last words.
  const publishForRun = (
    targets: readonly ConfiguredChannel[],
    fullEnvelope: Envelope,
    settle: (stored: boolean) => void,
    { isRequest = false } = {},
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      // The next process has the answer to a question, if one comes.
      const isForNobody = isRequest && !run.isHandedOver;
      const canBeLast = !isForNobody && !internals.isTransient(fullEnvelope.name);
      if (runEnded() && !(canBeLast && run.lastWords)) return Effect.void;
      const onStored = (): void => settle(true);
      return Effect.asVoid(internals.publishFromRun(targets, fullEnvelope, onStored, canBeLast));
    });
  /**
   * Queues `publish` (an emit of event `name`, `by` the call of a tool or the agent itself) on the run's
   * outbox; `false` when that is closed. A durable emit is tracked from the call on, so a read right
   * after it waits for it. It always settles: with `true` once stored, else with `false` (refused,
   * over a limit, the store failed, the run ended first, or the outbox was dropped with the emit
   * still in it).
   */
  const enqueueEmit = (
    name: string,
    publish: (settle: (stored: boolean) => void) => Effect.Effect<void>,
    by?: TracedToolCall,
  ): boolean => {
    let settle = (_stored: boolean): void => {};
    if (!internals.isTransient(name)) {
      let resolve!: () => void;
      const stored = new Promise<void>((done) => {
        resolve = done;
      });
      settle = (wasStored) => {
        if (!unstored.delete(stored)) return;
        run.unstored.delete(settle);
        if (!wasStored) {
          lostEmit = true;
          calls.cut(by?.toolCallId);
        }
        resolve();
      };
      unstored.add(stored);
      run.unstored.add(settle);
    }
    const queued = internals.enqueue(
      run,
      publish(settle).pipe(Effect.ensuring(Effect.sync(() => settle(false)))),
    );
    if (!queued) settle(false);
    return queued;
  };
  /**
   * Read-your-writes: resolves once the emits the agent issued so far are settled. Rejects with
   * `AgentAbortedError` when one of this invocation was dropped instead of stored; that only
   * happens once the run has ended (or the network stopped), so the read could not include it.
   */
  const awaitOwnEmits = async (): Promise<void> => {
    await Promise.all([...unstored]);
    if (lostEmit) throw new AgentAbortedError(run.outcome?.status ?? 'cancelled');
  };
  /**
   * The signal of an invocation that is over still aborts at the end of the run, for what its agent
   * did not wait for (the slower one of a race). Not after a transient event: a run may have any
   * number of those.
   */
  const leaveBehind = (controller: AbortController): void => {
    if (run.outcome) controller.abort();
    else if (!entry.transient) run.leftBehind.add(controller);
  };
  /** Whether an event of `invocation` is one of the last words of the run, which was cancelled. */
  const takesLastWord = (name: string, invocation: CallScope): boolean =>
    takesLastWords(run) && !invocation.isOver() && !internals.isTransient(name);
  /** Nothing an agent emits after the end of its run is published. It should know when it had time. */
  const reportLateEmit = (name: string, { payload }: RunOutcome): void => {
    if (!('reason' in payload) || payload.reason !== 'settled') return;
    internals.logger.warn(
      `[m4trix] dropped "${name}" of agent "${agentId}": its logic had returned and nothing was ` +
        'left to do in the run, so that is complete. Let the logic wait for what it still emits.',
      { event: name, agentId, runId: meta.runId },
    );
  };
  /** The run was told that the invocation has failed, or the log was: once is enough. */
  let isFailureTold = false;
  /** A run that is over cannot fail any more, so nobody is told of what fails in it then. */
  const logLateFailure = (error: unknown): void => {
    if (!run.outcome || isFailureTold) return;
    isFailureTold = true;
    // In the next process the agent handles its event again, and fails there if it has to.
    isCutShort = true;
    if (run.isHandedOver) return;
    logFailure(internals.logger, meta, agentFailureOutcome(agentId, error), {
      andRun: run.outcome.status,
    });
  };
  /**
   * Queues `report`, which tells the run of `error`, behind the invocation's emits: when one of them
   * completes the run, or `complete()` does, that wins.
   */
  const enqueueFailure = (error: unknown, report: Effect.Effect<unknown>): void => {
    // Also called when the queue is dropped, which is what the end of the run does with it.
    const isLate = (): void => {
      run.unstored.delete(isLate);
      logLateFailure(error);
    };
    run.unstored.add(isLate);
    const queued = internals.enqueue(
      run,
      Effect.suspend(() => {
        if (run.outcome) return Effect.sync(isLate);
        run.unstored.delete(isLate);
        isFailureTold = true;
        return Effect.asVoid(report);
      }),
    );
    if (!queued) isLate();
  };
  /**
   * The channels the agent publishes to that accept `name`. Throws `EmitValidationError` (reason
   * `channel`) when it has some and none does. For one that came with a tool nobody has chosen them:
   * what they do not take is only stored.
   */
  const targetsFor = (name: string): readonly ConfiguredChannel[] => {
    const targets = publishesTo.filter((channel) => channelAcceptsEvent(channel, name));
    if (targets.length === 0 && attached.publishesTo?.length) {
      throw new EmitValidationError({
        eventName: name,
        agentId,
        reason: 'channel',
        allowed: publishesTo.map((channel) => channel.name),
      });
    }
    return targets;
  };
  // Everything the invocation emits is one hop further from the start than its trigger.
  const emitMeta: EventMeta & { readonly depth: number } = {
    agentId,
    runId: meta.runId,
    contextId: meta.contextId,
    ...(meta.principalId !== undefined && { principalId: meta.principalId }),
    ...(meta.correlationId !== undefined && { correlationId: meta.correlationId }),
    ...(meta.eventId !== undefined && { causationId: meta.eventId }),
    depth: (meta.depth ?? 0) + 1,
  };
  /** What it emits for the call of a tool says so. */
  const metaFor = (tool: TracedToolCall | undefined): typeof emitMeta =>
    tool ? { ...emitMeta, toolCallId: tool.toolCallId } : emitMeta;
  /** What the ledger is told of it when it is over; nobody is given a transient event again. */
  const isNoted = !entry.transient && internals.notes.areKept(run);
  const handling = { agentId, trigger: envelope };
  const took: string[] = [];
  /** The correlations of what it has asked. */
  const asked = new Set<string>();
  const { resumed } = run;
  const eventId = meta.eventId as string;
  const attempt = resumed?.work.attemptAt(eventId) ?? 1;
  /** What it has done already, in a process that is gone. */
  const earlier =
    resumed && attempt > 1
      ? createEarlierInvocation({
          agentId,
          eventId,
          work: resumed.work,
          children: resumed.children,
          afterCrash: attached.afterCrash,
        })
      : undefined;
  /** What its logic is told and the log does not say, for when it has to be told that again. */
  const told =
    isNoted && attached.afterCrash === 'rerun'
      ? createTold({
          earlier: resumed?.work.toldTo(agentId, eventId),
          isTransient: internals.isTransient,
          onTaken: (id) => took.push(id),
          // In order with what it emits, and with what it has taken, which is stored before.
          write: (note, n) =>
            new Promise((resolve) => {
              const done = (): void => {
                run.unstored.delete(done);
                resolve();
              };
              run.unstored.add(done);
              const noting = internals.notes.told(run, handling, n, note);
              if (!internals.enqueue(run, Effect.ensuring(noting, Effect.sync(done)))) done();
            }),
        })
      : undefined;
  const { logger, payloads } = internals;
  const tellDifference = createDifferenceLog({ agentId, runId: meta.runId, logger });
  const stepOf = (event: Envelope, tool: TracedToolCall | undefined): Step => {
    const copy = payloads.storedCopyOf(event, []);
    const payload = Result.isSuccess(copy) ? copy.success.payload : undefined;
    return { name: event.name, toolCallId: tool?.toolCallId, payload };
  };
  for (const id of earlier?.asks ?? []) asked.add(id);
  /** It is over: nobody waits any more for what it began in an earlier process and has not come to. */
  const leaveEarlier = (): void => {
    for (const difference of earlier?.differences() ?? []) tellDifference(difference);
    for (const id of earlier?.asks ?? []) {
      const ask = run.asks.get(id);
      if (ask?.state === 'open') ask.state = 'given-up';
    }
    const left = new Set(earlier?.unclaimed().map(({ started }) => started.payload.runId));
    for (const child of run.children) {
      if (left.has(child.meta.runId)) Effect.runFork(plane.endRun(child.meta, PARENT_ENDED));
    }
    // What it had taken then, and not this time, it gets as its next events.
    if (told) returnToMailbox(attached, run, told.leave());
  };
  /** What the ledger is to know of it. */
  const result = () => ({
    usage: spending.usage(),
    took,
    gaveUp: [...asked].filter((id) => run.asks.get(id)?.state !== 'answered'),
  });
  /** What waits until the store has the runs that it has begun: before that nobody else finds them. */
  const opening: Array<{ readonly run: ClaimedRun['run']; readonly by: string | undefined }> = [];
  const awaitOpening = Effect.suspend(() => Effect.forEach(opening, ({ run }) => run.awaitStored));
  /** Whether something of what it did has come to nothing, so that the next process has to do it. */
  const isUndone = (): boolean =>
    run.isHandedOver && (lostEmit || isCutShort || opening.some(({ run }) => run.neverBegan()));
  let openCalls: OpenCalls | undefined;
  const calls = createKeptCalls(run, {
    before: (toolCallId) => resumed?.work.notes.called(agentId, toolCallId) ?? [],
    note: (toolCallId, n, note) =>
      Effect.runPromise(internals.notes.called(run, handling, toolCallId, n, note)),
    settled: async () => {
      const { told } = openCalls as OpenCalls;
      await Promise.all([...unstored, Effect.runPromise(Effect.andThen(told, awaitOpening))]);
      for (const { run, by } of opening) if (run.neverBegan()) calls.cut(by);
    },
  });
  const spending = spendingIn(run, handling, entry.transient);
  const nameOf = createNames();
  const callIdOf = (toolName: string, input: unknown): string =>
    nameOf(`${meta.eventId}:${agentId}:${toolName}`, input);
  /** The steps of `ctx.once`. `tooLate`: what one comes to, in a tool or not, when the run is over. */
  const onceOf = (tooLate: (by?: Pick<TracedToolCall, 'toolCallId'>) => Promise<never>): Once => {
    const steps = createOnce({
      runId: meta.runId,
      agentId,
      eventId,
      find: (id, toolCallId) => {
        const note = resumed?.work.notes.once.get(id);
        if (note) spending.stepFound(toolCallId);
        return note;
      },
      mayBegin: async (toolCallId) => {
        await told?.keep();
        const by = toolCallId === undefined ? undefined : { toolCallId };
        if (!(await isSureOf(run))) await tooLate(by);
      },
      keep: async (id, note) => {
        // What an agent does after its run was cancelled, to leave all in order, is of no use later.
        if (!isNoted || !isNotable(run)) return note;
        const kept = await Effect.runPromise(internals.notes.once(run, handling, id, note));
        // The store has failed, or another process has the run by now.
        return run.outcome && !run.lastWords && !run.isHandedOver ? tooLate() : kept;
      },
    });
    return {
      within: (call) => {
        const once = steps.within(call);
        /** The next process goes on from there, and only that one, but for a call that ends here. */
        const isTooLate = (): boolean => run.isHandedOver && !calls.isEnding(call.tool?.toolCallId);
        return (key, fn) => {
          const isOver = run.outcome && !run.isHandedOver && !takesLastWords(run);
          if (isOver || isTooLate()) return tooLate(call.tool);
          const step = untilNoted(run, once(key, fn));
          return handled(
            step.then((result) => {
              if (isNoted) spending.stepDone(call.tool?.toolCallId);
              return isTooLate() ? tooLate() : result;
            }),
          );
        };
      },
    };
  };
  // The run's principal as it was claimed (e.g. from `auth`), else just its id.
  const principal: Principal | undefined =
    run.owner?.principal ?? (meta.principalId !== undefined ? { id: meta.principalId } : undefined);
  const historyScope: HistoryScope = {
    runId: meta.runId,
    contextId: meta.contextId,
    ...(meta.principalId !== undefined && { principalId: meta.principalId }),
  };
  // What was dropped is in no history, so it is no reason to refuse the rest.
  const history = internals.historyAfter(historyScope, () => Promise.all(unstored));
  // `ctx.folds` of the invocation: cached per context (or run) in the plane, read over its history.
  const foldReader = createFoldReader({
    history: plane.history(historyScope),
    cache: {
      cache: internals.foldCache,
      scope: { ...storeKeyOf(meta), runId: meta.runId },
      runActive: () => !runEnded(),
    },
    // A read starts once the invocation's earlier emits are stored; with none pending, right away.
    beforeRead: () => (unstored.size === 0 && !lostEmit ? undefined : awaitOwnEmits()),
    // The runtime publishes a fold's checkpoint for the invocation, in order with its emits: so
    // the read after it waits for it, and it never outruns an emit made before the compaction.
    publishCheckpoint: ({ name, payload }) => {
      told?.keep();
      enqueueEmit(name, (settle) => publishForRun([], { name, meta: emitMeta, payload }, settle));
    },
    // Old history never breaks a read: what does not decode is left out, and reported.
    onSkip: internals.reportSkip,
    onRead: foldReadReporter(internals.metric),
  });
  /** `ctx.inbox` of an invocation, until that `isOver`. What is stored already comes first. */
  const inboxOf = (isOver: () => boolean): OpenInbox<Envelope> => {
    const waiting = (wants: Wants): Envelope[] => {
      if (run.outcome || isOver()) return [];
      const steering = internals.steering.waiting(attached, run, wants);
      return [...waitingInMailbox(attached, run, wants), ...steering].map(triggerOf);
    };
    return {
      peek: (only) => waiting(wantsOnly(only)),
      has: (only) => waiting(takesOnly(only)).length > 0,
      take: (only?: ReadonlyArray<{ readonly name: string }>): Envelope[] => {
        if (run.outcome || isOver()) return [];
        const wants = takesOnly(only);
        const taken = takeFromMailbox(attached, run, wants);
        for (const { envelope, publish, drop } of internals.steering.take(attached, run, wants)) {
          const isQueued = enqueueEmit(envelope.name, (settle) =>
            Effect.andThen(
              publish(() => settle(true)),
              // When the run goes on without it, another one has it: nothing is lost to a read then.
              Effect.sync(() => settle(!runEnded())),
            ),
          );
          if (isQueued) taken.push(envelope);
          else drop();
        }
        if (isNoted) {
          const durable = taken.filter(({ name }) => !internals.isTransient(name));
          took.push(...durable.map((event) => event.meta.eventId as string));
        }
        return taken.map(triggerOf);
      },
    };
  };
  /** The same as its logic is to see it. */
  const toldInbox = (isOver: () => boolean): OpenInbox<Envelope> => {
    const inbox = inboxOf(isOver);
    return told?.inbox(inbox, () => run.outcome !== undefined || isOver()) ?? inbox;
  };
  const detachedKeys = createDetachedKeys(agentId, eventId);
  const invokeAndTrace = Effect.fnUntraced(function* (place: Place | undefined) {
    if (isNoted && attached.afterCrash === 'fail') {
      const noted = internals.notes.begun(run, handling);
      yield* Effect.raceFirst(noted, Effect.asVoid(Deferred.await(run.ended)));
      if (run.outcome) return;
    }
    const scope = yield* Effect.promise(() =>
      networkTracer.onAgentInvokeStart({ agentId, channel, trigger: envelope }),
    );

    const invokedAt = yield* Clock.currentTimeMillis;
    const recordInvocation = (status: NetworkTraceStatus): Effect.Effect<void> =>
      internals.metric
        ? Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.sync(() =>
              internals.metric?.({
                name: 'm4trix.agent.invocation.duration_ms',
                kind: 'histogram',
                unit: 'ms',
                value: now - invokedAt,
                attributes: { agentId, status },
              }),
            ),
          )
        : Effect.void;

    const invokeAgent = (
      signal: AbortSignal,
      invocation: CallScope,
      openCalls: OpenCalls,
    ): Promise<void> => {
      const link = {
        callIdOf,
        once: onceOf((by) => openCalls.settle(Effect.never, invocation, by)),
        stored: awaitOwnEmits,
        keepCall: calls.keep,
        keptCall: calls.keptOf,
        begunBefore: (toolCallId: string) => {
          const child = earlier?.awaited(toolCallId);
          return child && readRunBeside(history, child.started.payload);
        },
        isForgotten: internals.hasLedger
          ? undefined
          : (runId: string) => internals.runInfo(runId) === undefined,
      };
      return agent.invoke({
        triggerEvent: triggerOf(envelope),
        emit: linkedTo((userEvent: { name: string; payload: unknown }, tool?: TracedToolCall) => {
          if (run.outcome && !takesLastWord(userEvent.name, invocation)) {
            if (!internals.isTransient(userEvent.name)) calls.cut(tool?.toolCallId);
            return reportLateEmit(userEvent.name, run.outcome);
          }
          const targets = targetsFor(userEvent.name);
          const published: Envelope = {
            name: userEvent.name,
            meta: metaFor(tool),
            payload: userEvent.payload,
          };
          // Captured now: changing the payload after the emit changes nothing stored.
          internals.payloads.prepareEmit(published, attached);
          const publish = (): void => {
            if (!internals.isTransient(userEvent.name)) told?.keep();
            enqueueEmit(
              userEvent.name,
              (settle) => publishForRun(targets, published, settle),
              tool,
            );
          };
          if (earlier) earlier.emit(stepOf(published, tool), publish);
          else publish();
        }, link),
        ask: linkedTo(
          async (
            userEvent: { name: string; payload: unknown },
            awaited: AwaitedEvents,
            options: AskOptions = {},
            tool?: TracedToolCall,
          ): Promise<unknown> => {
            const targets = targetsFor(userEvent.name);
            // Too late: nobody would answer.
            if (run.outcome) return openCalls.settle(Effect.never, invocation, tool);
            internals.expectEvents(awaited);
            // One id for both: so it is known to be a question wherever it is read (`isQuestion`).
            const id = crypto.randomUUID();
            const asks: Envelope = {
              name: userEvent.name,
              // An `eventId` up front: the transport tells the request from its replies by it.
              meta: { ...metaFor(tool), correlationId: id, eventId: id },
              payload: userEvent.payload,
            };
            payloads.prepareEmit(asks, attached);
            const found = earlier?.asked(stepOf(asks, tool));
            const { timeout } = options;
            const hasTimedOut =
              found !== undefined && told?.hasTimedOut(found.it.meta.eventId as string);
            // An answer that is never stored may have come and gone: it is asked for once more.
            const isLost = [awaited].flat().some(({ name }) => internals.isTransient(name));
            const stored = isLost && !hasTimedOut ? undefined : found?.it;
            if (stored && found?.isOther) {
              tellDifference({ did: 'asked', name: userEvent.name, isNew: false });
            }
            const request = stored ? { ...asks, meta: stored.meta } : asks;
            const correlationId = stored?.meta.eventId ?? id;
            asked.add(correlationId);
            if (hasTimedOut && timeout !== undefined) {
              const error = new AskTimeoutError(userEvent.name, timeout);
              return openCalls.settle(Effect.fail(error), invocation);
            }
            const answer = askInRun({
              asks: run.asks,
              request,
              correlationId,
              within: meta.correlationId,
              awaited,
              options,
              transport: internals.transport,
              ...(stored && {
                earlier: {
                  ask: run.asks.get(correlationId),
                  answers: Effect.map(
                    readPatiently(() => plane.history(historyScope).run(), {
                      runId: meta.runId,
                      logger,
                    }),
                    (events) =>
                      answersIn(events, {
                        request,
                        names: awaitedNames(awaited, 'ask'),
                        isAny: options.where !== undefined,
                        payloads,
                      }),
                  ),
                },
              }),
              enqueue: (around) => {
                if (stored) return enqueue(around(Effect.void));
                told?.keep();
                enqueueEmit(userEvent.name, (settle) =>
                  around(publishForRun(targets, request, settle, { isRequest: true })),
                );
              },
            }).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (!(error instanceof AskTimeoutError)) return;
                  told?.timedOut(correlationId);
                  // At once: whoever handles the event next would wait for that long again.
                  told?.keep();
                }),
              ),
            );
            return awaitedResult(awaited, await openCalls.settle(answer, invocation, tool));
          },
          link,
        ),
        ...childRunsOf({
          internals,
          attached,
          parent: { meta: { runId: meta.runId, contextId: meta.contextId }, run },
          emitMeta,
          principal,
          scope,
          place,
          invocation,
          openCalls,
          earlier,
          stepOf,
          tellDifference,
          told,
          keyOf: internals.notes.areKept(run) ? detachedKeys : () => undefined,
          onBegun: ({ run }, by) => {
            if (isNoted) opening.push({ run, by });
          },
          onTooLate: () => {
            isCutShort = true;
          },
        }),
        layers,
        history,
        foldReader,
        inbox: toldInbox(() => signal.aborted || invocation.isOver()),
        hasAgent: internals.hasAgent,
        principal,
        attempt,
        tracing: traceUntil(scope, signal),
        signal,
        reportUsage: (report: UsageReport, source?: ReportDetails) => {
          const toolCallId = source?.tool?.toolCallId;
          const added = internals.reportUsage(run, meta, report, {
            agentId,
            source,
            tracer: networkTracer,
            scope,
            isCounted: (usage) => spending.isCounted(usage, toolCallId),
          });
          if (added && internals.notes.areKept(run)) spending.add(added, toolCallId);
        },
        complete: () =>
          enqueue(
            Effect.suspend(() => {
              isCutShort ||= runEnded();
              const outcome = {
                status: 'completed',
                payload: { reason: 'agent', agentId },
              } as const;
              return Effect.asVoid(plane.endRun(meta, outcome));
            }),
          ),
        fail: (error: unknown) => {
          if (isAbortOf(signal, error)) return;
          enqueueFailure(error, plane.endRun(meta, agentFailureOutcome(agentId, error)));
        },
      });
    };
    let invocation: Promise<void> | undefined;
    let finished: Effect.Effect<void> | undefined;
    const controller = new AbortController();
    const begin = Effect.tryPromise({
      try: (interrupted) => {
        const { signal } = controller;
        const stop = (): void => controller.abort(reasonToLeave(run));
        interrupted.addEventListener('abort', stop, { once: true });
        if (place) signal.addEventListener('abort', place.stop, { once: true });
        const scope = createCallScope(signal);
        openCalls = createOpenCalls(run, signal, calls);
        finished = finishOf(signal, scope);
        invocation = invokeAgent(signal, scope, openCalls).finally(scope.end);
        // Its logic has run up to its first wait.
        turn?.begun();
        return invocation;
      },
      catch: (error: unknown) => error,
    });
    // The run may have been cancelled while its start was traced: that has no last words then.
    const invoke = Effect.suspend(() => (run.lastWords || run.isCut ? Effect.never : begin));

    const attributes = () => ({
      agentId,
      'event.name': envelope.name,
      'event.payload': payloadForSpan(envelope.payload),
    });
    const traced = inSpan(inSpan(invoke, 'agent.invoke', attributes), 'agent.listen', () => ({
      ...attributes(),
      channel,
    }));
    const ending: InvocationResult = yield* (
      turn ? Effect.andThen(turn.before, traced) : traced
    ).pipe(
      Effect.match({
        onSuccess: (): InvocationResult => ({ _tag: 'returned' }),
        onFailure: (error): InvocationResult => ({ _tag: 'threw', error }),
      }),
      Effect.raceFirst(
        Deferred.await(run.ended).pipe(
          Effect.map((outcome): InvocationResult => ({ _tag: 'aborted', outcome })),
        ),
      ),
    );

    if (ending._tag !== 'aborted') {
      leaveBehind(controller);
      leaveEarlier();
    }
    yield* recordInvocation(
      ending._tag === 'returned'
        ? 'ok'
        : ending._tag === 'threw'
          ? 'error'
          : outcomeTraceStatus(ending.outcome),
    );
    switch (ending._tag) {
      case 'returned':
        yield* Effect.promise(() =>
          networkTracer.onAgentInvokeEnd(scope, undefined, { status: 'ok' }),
        );
        // Behind what it emitted: once that is stored, and not when it has ended the run.
        if (isNoted) {
          const note = Effect.sync(() => {
            if (!isUndone()) internals.notes.handledSoon(run, handling, result());
          });
          enqueue(
            Effect.sync(() => {
              if (opening.length === 0) Effect.runSync(note);
              // One may wait in line for its conversation, and holds up nothing else here.
              else untilNoted(run, Effect.runPromise(Effect.andThen(awaitOpening, note)));
            }),
          );
        }
        return;
      case 'threw':
        yield* Effect.promise(() =>
          networkTracer.onAgentInvokeEnd(scope, ending.error as Error, { status: 'error' }),
        );
        enqueueFailure(
          ending.error,
          Effect.suspend(() => {
            const { error } = ending;
            const note = (ask: string | undefined): Effect.Effect<void> =>
              internals.notes.handled(run, handling, { ...result(), failure: { error, ask } });
            return internals.reportAgentError(envelope, agentId, error, isNoted ? note : undefined);
          }),
        );
        return;
      case 'aborted':
        // Cut short by a completed run is a normal shutdown; otherwise the span records why.
        yield* Effect.promise(() =>
          networkTracer.onAgentInvokeEnd(
            scope,
            ending.outcome.status === 'completed'
              ? undefined
              : (reasonToLeave(run) ?? new AgentAbortedError(ending.outcome.status)),
            { status: outcomeTraceStatus(ending.outcome) },
          ),
        );
        invocation?.catch((error: unknown) => {
          if (!isAbortOf(controller.signal, error)) logLateFailure(error);
        });
        if (openCalls) yield* openCalls.told;
        if (run.isHandedOver) yield* returnedInTime(run, invocation);
        else if (finished) yield* finishedInTime(run, finished);
        return;
    }
  });

  // `endRun` waits for tracked invocations, so their spans close before the run's.
  const tracked = (place?: Place) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const settled = Deferred.makeUnsafe<void>();
        run.invocations.add(settled);
        return settled;
      }),
      () => invokeAndTrace(place),
      (settled) =>
        Effect.sync(() => {
          run.invocations.delete(settled);
          Deferred.doneUnsafe(settled, Exit.void);
        }),
    );
  // An ended run starts no new invocations, including ones that waited for a permit.
  const guarded = (place?: Place) =>
    Effect.suspend(() => (runEnded() ? Effect.void : tracked(place)));

  /** It may be waited for by those it waits for. */
  const onStuck = (): void =>
    internals.logger.warn(
      `[m4trix] agent "${agentId}" has waited ${LONG_WAIT / 1_000} seconds for a place to handle ` +
        `"${envelope.name}", as .concurrency(${agent.getConcurrency?.()}) allows no more at once: ` +
        'invocations in the runs above its own have them all. If those wait for it, as with ask(), ' +
        'none of them ever goes on: use run() there instead, which gives the place up while it ' +
        'waits, or a higher cap',
      { agentId, event: envelope.name, runId: meta.runId },
    );
  return (
    attached.permits
      ? withPlace(attached.permits, Deferred.await(run.ended), guarded, { run, onStuck })
      : guarded()
  ).pipe(
    // Agent failures are handled above; anything reaching here is a runtime defect.
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            internals.logger.error(`[m4trix] agent ${agentId} failed:`, Cause.pretty(cause));
          }),
    ),
  );
}
