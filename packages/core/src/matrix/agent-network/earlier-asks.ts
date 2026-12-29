import { Deferred, Effect, Exit, Result, Schedule } from 'effect';
import type { NetworkLogger } from '../logger.js';
import type { Ask, RunAsks } from './asks.js';
import { isAsk } from './earlier-invocation.js';
import { type EarlierWork, isFromOutside } from './earlier-work.js';
import type { Envelope } from './envelope.js';
import type { EventPayloads } from './event-payloads.js';
import { AskFailedError } from './replies.js';
import { type AgentErrorPayload, RunLifecycleEvent } from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/**
 * The asks that agents made in a run before their process was gone. Who asked does so again (see
 * `askInRun`), but until then the run has to know of them: an agent may fail on such a request, or
 * somebody may answer it from outside.
 */

/** Has `asks` know those that `work` has, as they stood when the process was gone. */
export function recallAsks(asks: RunAsks, work: EarlierWork): void {
  const byId = new Map(work.log.map((event) => [event.meta.eventId, event]));
  const failures = failuresIn(work, byId);
  const givenUp = new Set([
    ...work.notes.handled.flatMap(({ gaveUp = [] }) => gaveUp),
    ...[...work.notes.told.values()].flat().flatMap(({ timedOut = [] }) => timedOut),
  ]);
  // Nearly always the answer. If not, only who asks can say so.
  const saidTo = new Set(work.log.filter(isFromOutside).map(({ meta }) => meta.correlationId));
  for (const event of work.log) {
    if (!isAsk(event)) continue;
    const { eventId: id, agent = '', causationId = '' } = event.meta;
    const failed = failures.get(id);
    const failure = Deferred.makeUnsafe<never, AskFailedError>();
    if (failed) {
      const { agentId, trigger, error } = failed;
      const cause = Object.assign(new Error(error.message), { name: error.name });
      const why = new AskFailedError(event.name, agentId, cause, trigger);
      Deferred.doneUnsafe(failure, Exit.fail(why));
    }
    const isOver = work.isHandled(agent, causationId);
    const ask: Ask = {
      id,
      eventName: event.name,
      // Only who asks can say: so nobody takes it for one that an agent has to answer.
      answers: UNKNOWN,
      agentId: agent,
      trigger: causationId,
      within: byId.get(causationId)?.meta.correlationId,
      failure,
      state:
        failed || givenUp.has(id) ? 'given-up' : isOver || saidTo.has(id) ? 'answered' : 'open',
      promisedTo: work.promised.get(id),
      isAnswer: ({ meta }) => {
        const isIt = meta.correlationId === id && meta.eventId !== id;
        if (isIt) ask.state = 'answered';
        return isIt;
      },
    };
    asks.set(id, ask);
  }
}

const UNKNOWN: ReadonlySet<string> = new Set(['']);

/** The failures that an ask was told of, by its correlation. */
function failuresIn(
  { log, notes }: EarlierWork,
  byId: ReadonlyMap<string | undefined, StoredEvent>,
): Map<string, AgentErrorPayload> {
  const failures = new Map<string, AgentErrorPayload>();
  for (const { agentId, eventId, error, ask } of notes.handled) {
    if (!error || ask === undefined) continue;
    failures.set(ask, { agentId, trigger: byId.get(eventId)?.name ?? '', error });
  }
  for (const { name, meta, payload } of log) {
    if (name !== RunLifecycleEvent.agentError || meta.correlationId === undefined) continue;
    failures.set(meta.correlationId, payload as AgentErrorPayload);
  }
  return failures;
}

/**
 * What `read` reads from the store, once that answers: it is asked again and again. Who waits for an
 * answer would take an error of the store for one of whom it asked.
 */
export const readPatiently = <A>(
  read: () => Promise<A>,
  { runId, logger }: { runId: string; logger: Pick<Required<NetworkLogger>, 'error'> },
): Effect.Effect<A> => {
  let hasFailed = false;
  return Effect.tryPromise({ try: read, catch: (error) => error }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        if (hasFailed) return;
        hasFailed = true;
        logger.error(`[m4trix] could not read the events of run ${runId}, trying again:`, error);
      }),
    ),
    Effect.retry(Schedule.min([Schedule.exponential('100 millis'), Schedule.spaced('5 seconds')])),
    Effect.orDie,
  );
};

/**
 * The events that may answer `request`, one of an earlier process, among those that the run has by
 * now: `names` with its correlation, or any of them when who asks says which one it is (`isAny`).
 * Throws for one that nobody can read any more.
 */
export function answersIn(
  events: readonly StoredEvent[],
  of: {
    readonly request: Envelope;
    readonly names: ReadonlySet<string>;
    readonly isAny: boolean;
    readonly payloads: Pick<EventPayloads, 'readStored' | 'whereUnreadable'>;
  },
): Envelope[] {
  const { request, names, isAny, payloads } = of;
  const { eventId, correlationId } = request.meta;
  const after = events.slice(events.findIndex(({ meta }) => meta.eventId === eventId) + 1);
  return after
    .filter(({ name, meta }) => names.has(name) && (isAny || meta.correlationId === correlationId))
    .map((event) => {
      const payload = payloads.readStored(event);
      if (Result.isSuccess(payload)) {
        return { name: event.name, meta: event.meta, payload: payload.success };
      }
      throw new Error(
        `ask: the stored answer ${JSON.stringify(event.name)} (${event.meta.eventId}) to ` +
          `${JSON.stringify(request.name)} does not decode with the event's schema any more` +
          `${payloads.whereUnreadable(event)}. Change schemas so that stored events still do`,
      );
    });
}
