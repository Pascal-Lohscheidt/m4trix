import { Effect, Result } from 'effect';
import { recallAsks } from './earlier-asks.js';
import type { EarlierWork } from './earlier-work.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { PlaneInternals } from './plane-internals.js';
import type { RunData } from './run-data.js';
import {
  abandonedOutcome,
  isReservedEventName,
  type RunLifecycleEnvelope,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/** A run that this process carries on, and what there is to say in it first. */
export type Replay = {
  readonly internals: PlaneInternals;
  readonly meta: RunMeta;
  readonly principalId: string | undefined;
  readonly data: RunData;
  readonly work: EarlierWork;
  /** What the process before this one did not come to say, in its order. */
  readonly unsaid: () => ReadonlyArray<{
    readonly envelope: RunLifecycleEnvelope;
    readonly toAgents: boolean;
  }>;
  /** Whether agents are told of the end of the run that `event`, an `m4trix:child.ended`, is about. */
  readonly isForAgents: (event: StoredEvent) => boolean;
  /** Finds the answer that such an event only names. */
  readonly recall: (ended: Envelope) => Promise<void>;
  readonly end: (outcome: RunOutcome) => Effect.Effect<unknown>;
};

type Pending = {
  readonly envelope: Envelope;
  readonly channels: StoredEvent['channels'];
  readonly isFor: (agentId: string) => boolean;
};

/**
 * Has a run go on from where the log and the notes of it end: says that it does, and gives every
 * agent the events that it has not handled, in their order. When the log ends the run, all that is
 * left is to say so. A run that cannot go on fails with the kind `abandoned`.
 */
export const replayRun = (replay: Replay): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { internals, meta, principalId, data, work, unsaid, recall, end } = replay;
    const { run } = internals.runOf(meta);
    if (run.outcome) return;
    const fail = (why: string): Effect.Effect<void> => Effect.asVoid(end(abandonedOutcome(why)));

    const start = JSON.stringify(data.start.name);
    if (!work.log.some((event) => event.meta.eventId === data.start.eventId)) {
      return yield* fail(
        `it began with ${start}, a transient event. Those are never stored, so no other process can ` +
          'carry it on',
      );
    }
    const ending = work.log.find((event) => {
      const read = internals.payloads.readStored(event);
      return Result.isSuccess(read) && internals.isEnding({ ...event, payload: read.success });
    });
    if (ending) {
      const payload = { reason: 'terminal-event' as const, event: ending.name };
      return yield* Effect.asVoid(end({ status: 'completed', payload }));
    }
    const pending = pendingIn(replay);
    if (Result.isFailure(pending)) return yield* fail(pending.failure);
    const spent = internals.budgetSpent(run);
    if (spent) return yield* internals.failOnLimit(meta, spent);

    recallAsks(run.asks, work);
    const recovered: RunLifecycleEnvelope = {
      name: RunLifecycleEvent.recovered,
      meta: { ...meta, ...(principalId !== undefined && { principalId }) },
      payload: { attempt: work.attempt },
    };
    yield* internals.tellRun(recovered, { toAgents: false });
    for (const { envelope, toAgents } of unsaid()) yield* internals.tellRun(envelope, { toAgents });
    for (const { envelope, channels, isFor } of pending.success) {
      if (envelope.name === RunLifecycleEvent.childEnded) {
        // What agents get without it says at least how the run ended.
        yield* Effect.ignore(Effect.tryPromise(() => recall(envelope)));
      }
      yield* internals.deliverAgain(envelope, channels, isFor);
    }
    internals.isUpToDate(run);
  });

/** The events that agents have yet to handle, or why they cannot get one of them. */
function pendingIn({ internals, work, isForAgents }: Replay): Result.Result<Pending[], string> {
  const pending: Pending[] = [];
  const mustNotRunAgain = (agentId: string, eventId: string): boolean =>
    internals.agentOf(agentId)?.afterCrash === 'fail' &&
    work.notes.begun.some((begun) => begun.agentId === agentId && begun.eventId === eventId);
  for (const event of work.log) {
    const { name, meta, channels } = event;
    const isEnd = name === RunLifecycleEvent.childEnded;
    if (isEnd ? !isForAgents(event) : isReservedEventName(name)) continue;
    const isFor = (agentId: string): boolean => !work.isHandled(agentId, meta.eventId as string);
    const agentIds = internals.listenersOf(event).filter(isFor);
    const [agentId] = agentIds;
    if (agentId === undefined) continue;
    const begun = agentIds.find((id) => mustNotRunAgain(id, meta.eventId as string));
    if (begun !== undefined) {
      return Result.fail(
        `agent "${begun}" was at work on ${JSON.stringify(name)} (${meta.eventId}) when its process ` +
          "stopped, and .afterCrash('fail') says that it must not begin with that again",
      );
    }
    const payload = internals.payloads.readStored(event);
    if (Result.isFailure(payload)) {
      const where = internals.payloads.whereUnreadable(event);
      return Result.fail(
        `agent "${agentId}" was still to handle ${JSON.stringify(name)} (${meta.eventId}), and its ` +
          `stored payload does not decode with the event's schema any more${where}. Change schemas ` +
          'so that stored events still do',
      );
    }
    pending.push({ envelope: { name, meta, payload: payload.success }, channels, isFor });
  }
  return Result.succeed(pending);
}
