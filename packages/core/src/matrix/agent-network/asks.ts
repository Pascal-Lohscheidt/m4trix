import { Deferred, Effect, Exit, Scope } from 'effect';
import { assertDuration } from '../duration.js';
import type { Envelope } from './envelope.js';
import type { EventTransport } from './event-transport.js';
import {
  AskFailedError,
  type AskOptions,
  type AskTimeoutError,
  type AwaitedEvents,
  awaitedNames,
  awaitReplyWithin,
} from './replies.js';

/** An `ask` made in a run. */
export type Ask = {
  /** The correlation of its request, which is its own. */
  readonly id: string;
  /** Name of its request. */
  readonly eventName: string;
  /** Names of the events that may answer it. */
  readonly answers: ReadonlySet<string>;
  /** The agent that asked, and the id of the event it was handling. */
  readonly agentId: string | undefined;
  readonly trigger: string | undefined;
  /** The ask the asker was handling itself when it asked, by its correlation (nested asks). */
  readonly within: string | undefined;
  readonly failure: Deferred.Deferred<never, AskFailedError>;
  /** `given-up`: its asker was told that no answer comes (a failure, a timeout). */
  state: 'open' | 'answered' | 'given-up';
  /** Whether an event answers it, which it has then; unset until its request is on its way. */
  isAnswer?: (candidate: Envelope) => boolean;
  /** The id of the event that it was promised (see `takeAnswer`): no other one from outside answers it. */
  promisedTo?: string | undefined;
  /** Its asker does not wait any more. */
  isOver?: boolean;
  /** Its asker is looked after, as that may be waiting for itself (see `watchForAskedBack`). */
  isWatched?: boolean;
};

/**
 * The asks made in a run, by the correlation of their request: every event the request causes
 * carries it, so an agent that fails on one of them is known to have failed for that ask. They stay
 * until the run ends, since a failure may come long after the answer.
 */
export type RunAsks = Map<string, Ask>;

/**
 * Tells who asked that `agentId` failed with `cause` on the event `trigger`: rejects the innermost
 * ask still open that caused it (`told`). `too-late` when that had been given up before.
 * `undefined` when the failure is nobody's answer: it was caused by no ask, or by one that has its
 * answer.
 */
export function failAsk(
  asks: RunAsks,
  trigger: Envelope,
  agentId: string,
  cause: unknown,
): 'told' | 'too-late' | undefined {
  const ask = askBehind(asks, trigger);
  if (!ask) return undefined;
  if (ask.state === 'given-up') return 'too-late';
  ask.state = 'given-up';
  Deferred.doneUnsafe(
    ask.failure,
    Exit.fail(new AskFailedError(ask.eventName, agentId, cause, trigger.name)),
  );
  return 'told';
}

/** The innermost ask that caused `event` and has no answer: a failure on `event` is one for it. */
export function askBehind(asks: RunAsks, { meta: { correlationId } }: Envelope): Ask | undefined {
  let ask = correlationId === undefined ? undefined : asks.get(correlationId);
  while (ask?.state === 'answered')
    ask = ask.within === undefined ? undefined : asks.get(ask.within);
  return ask;
}

/** The ask of `agentId` that `event` came of, if that one is still open. */
export function openAskBehind(asks: RunAsks, { meta }: Envelope, agentId: string): Ask | undefined {
  let ask = meta.correlationId === undefined ? undefined : asks.get(meta.correlationId);
  while (ask && !(ask.state === 'open' && ask.agentId === agentId)) {
    ask = ask.within === undefined ? undefined : asks.get(ask.within);
  }
  return ask;
}

/**
 * How many invocations wait for the answer to one of `asks` that only an agent gives: every event it
 * may be `isEmitted`. Any other comes from outside, at any time, such as that of a person.
 */
export function countAskers(asks: RunAsks, isEmitted: (eventName: string) => boolean): number {
  const askers = new Set<string>();
  for (const { state, answers, agentId, trigger } of asks.values()) {
    if (state === 'open' && [...answers].every(isEmitted)) askers.add(`${trigger} ${agentId}`);
  }
  return askers.size;
}

/**
 * Whether one of `asks` still waits for `event`. It has its answer from then on: no other event is
 * wanted for it, so publish this one.
 */
export function takeAnswer(asks: RunAsks, event: Envelope): boolean {
  const { eventId } = event.meta;
  let hasFailed = false;
  for (const ask of asks.values()) {
    const { state, promisedTo = eventId } = ask;
    if (state !== 'open' || promisedTo !== eventId) continue;
    try {
      if (!ask.isAnswer?.(event)) continue;
      ask.promisedTo = eventId;
      return true;
    } catch {
      // Its own `where`. Who asked is told of it by the transport, once that has the event.
      hasFailed = true;
    }
  }
  return hasFailed;
}

/** Takes that back: the event is not published after all, so the ask waits for another one. */
export function returnAnswer(asks: RunAsks, eventId: string): void {
  for (const ask of asks.values()) {
    if (ask.promisedTo !== eventId) continue;
    ask.promisedTo = undefined;
    ask.state = ask.isOver ? 'given-up' : 'open';
  }
}

type AskInRun = {
  readonly asks: RunAsks;
  readonly request: Envelope;
  /** The request's, which is the ask's own. */
  readonly correlationId: string;
  /** The correlation of the event the asker is handling. */
  readonly within: string | undefined;
  readonly awaited: AwaitedEvents;
  readonly options: AskOptions;
  readonly transport: EventTransport;
  /**
   * For a request that a process which is gone has published: the ask as the run has it since then, and
   * what the run has by now that may answer it. The first of these does, else whatever comes.
   */
  readonly earlier?: {
    readonly ask: Ask | undefined;
    readonly answers: Effect.Effect<readonly Envelope[]>;
  };
  /** Queues what `around` makes of publishing the request, with the invocation's other emits. */
  readonly enqueue: (around: (publish: Effect.Effect<void>) => Effect.Effect<void>) => void;
};

/**
 * Publishes `request` and waits for its answer: until it comes, `options.timeout` is over, or an
 * agent fails for this ask (`failAsk`).
 */
export function askInRun({
  asks,
  request,
  correlationId,
  within,
  awaited,
  options: { where, timeout },
  transport,
  earlier,
  enqueue,
}: AskInRun): Effect.Effect<Envelope, AskTimeoutError | AskFailedError> {
  const names = awaitedNames(awaited, 'ask');
  if (timeout !== undefined) assertDuration(timeout, 'ask: timeout');
  const { runId, principalId, agent, causationId } = request.meta;
  const ask: Ask = {
    id: correlationId,
    eventName: request.name,
    answers: names,
    agentId: agent,
    trigger: causationId,
    within,
    // An agent may have failed on it before this.
    failure: earlier?.ask?.failure ?? Deferred.makeUnsafe(),
    state: 'open',
    promisedTo: earlier?.ask?.promisedTo,
  };
  asks.set(correlationId, ask);
  /**
   * True for the answer. With `where` it need not carry the correlation, but it is always an event
   * of this very run: a transport may carry those of others.
   */
  const isReply = (candidate: Envelope): boolean => {
    const matches =
      names.has(candidate.name) &&
      candidate.meta.runId === runId &&
      candidate.meta.principalId === principalId &&
      (where
        ? where(candidate as Parameters<typeof where>[0])
        : candidate.meta.correlationId === correlationId);
    // Noted here, not where the answer arrives: who answered may fail right after it.
    if (matches && ask.state === 'open') ask.state = 'answered';
    return matches;
  };
  /** The run may have its answer by now: nobody else gives one until that is known. */
  let mayHaveAnswer = earlier?.ask?.state === 'answered';
  const takeAnswers = (): void => {
    if (!mayHaveAnswer) ask.isAnswer = isReply;
  };
  // Whoever has the request may answer it already.
  if (earlier) takeAnswers();
  /** The answer, when `next` gives the first one to come from now on. */
  const answerOr = (next: Effect.Effect<Envelope>): Effect.Effect<Envelope, AskTimeoutError> => {
    const wait = awaitReplyWithin(next, request.name, timeout);
    if (!earlier) return wait;
    // Looked for once it is waited for: so none gets lost in between. How long the store needs for that
    // counts towards no `timeout`: who had an answer the first time has to get it again.
    return Effect.flatMap(earlier.answers, (answers) => {
      const first = answers.find(isReply);
      if (first) return Effect.succeed(first);
      mayHaveAnswer = false;
      takeAnswers();
      return wait;
    });
  };
  return Effect.suspend(() => {
    // The waiter lives until nobody waits any more.
    const waiting = Effect.runSync(Scope.make());
    const published = Deferred.makeUnsafe<Effect.Effect<Envelope>>();
    // Registered and published in order with the invocation's other emits; the timeout starts then.
    enqueue((publish) =>
      Scope.provide(transport.expectReply(request, isReply), waiting).pipe(
        Effect.tap(() => {
          takeAnswers();
          return publish;
        }),
        Effect.flatMap((reply) => Deferred.succeed(published, reply)),
      ),
    );
    return Deferred.await(published).pipe(
      Effect.flatMap(answerOr),
      Effect.raceFirst(Deferred.await(ask.failure)),
      Effect.ensuring(
        Effect.suspend(() => {
          if (ask.state === 'open') ask.state = 'given-up';
          ask.isOver = true;
          return Scope.close(waiting, Exit.void);
        }),
      ),
    );
  });
}
