import { Deferred, Effect, Exit, Fiber, Result } from 'effect';
import type { Wants } from '../inbox.js';
import type { EventMeta } from './agent-network-event.js';
import { type AttachedAgent, hears } from './attached-agent.js';
import type { ChannelName } from './channel.js';
import { isReport } from './child-ended.js';
import type { Envelope } from './envelope.js';
import type { AcceptedPublish } from './event-payloads.js';
import { storeKeyOf } from './history.js';
import { hasTime } from './mailboxes.js';
import { internalsOf } from './plane-internals.js';
import { isReservedEventName } from './reserved-events.js';
import type { RunPlace, RunPlaces } from './run-places.js';
import type { RunRecord } from './run-records.js';
import type { RunningRun, RunRegistry } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/**
 * Steering: an event for the run that goes on in a conversation (`whenBusy: 'steer'`), whose agents
 * may be at work.
 *
 * Such an event is in line for its conversation like a run that waits for its turn (see `RunPlaces`),
 * and when that comes, it begins one. Until then it is outside the log, and is published in the run
 * that goes on as soon as an agent there has time for it, or takes it (`ctx.inbox`). The one or the
 * other: while it is on its way into a run it has no turn, and it is on its way into one at a time.
 *
 * That an agent has time does not mean that it gets to handle the event: another one may be about to
 * give the answer that ends the run. So where an answer is waited for, an event only goes to those
 * that have time when nothing else is going on in the run. An agent that is at work may take it at
 * any time.
 */

/** An event that steers, for as long as nobody handles it. */
export type Steerer = {
  /** The event as a run would begin with it. */
  readonly event: Envelope;
  /** Where it is published. */
  readonly channels: readonly ChannelName[];
  /** Names of the events that answer it, when somebody waits for that: the first one after it does. */
  answeredBy: ReadonlySet<string> | undefined;
  /** Nobody has it: it is not on its way into a run, nor about to begin one. */
  readonly isFree: () => boolean;
  /** It is on its way into a run, or into the run `runId`, which may still refuse it. */
  readonly isMoving: (runId?: string) => boolean;
  /** Succeeds once it is not on its way any more. */
  readonly settled: Effect.Effect<void>;
  /**
   * It is on its way into `run` from now on. Call what this returns with whether it is stored there;
   * only the first call counts.
   */
  readonly moveInto: (run: RunningRun) => (isStored: boolean) => void;
  /**
   * Has `follow` called with each run it is on its way into, now or later, before that has it. What
   * `follow` returns is called with whether the run took it, as soon as that is known.
   */
  readonly onMove: (follow: (run: RunningRun) => (isStored: boolean) => void) => void;
  readonly isTaken: () => boolean;
  /** Succeeds with the run that took it; with `undefined` when it begins its own, or is over. */
  readonly taken: Effect.Effect<RunningRun | undefined>;
  /**
   * What the run at `place` stores the event with (see `RunPlace.takeFrom`). Without it nobody can
   * know the event, should it come again, and it is stored like any other.
   */
  readonly storeIn: ((place: RunPlace, event?: StoredEvent) => Promise<void>) | undefined;
  /** No run takes it any more. */
  readonly close: () => void;
};

export function createSteerer(own: {
  readonly event: Envelope;
  readonly channels: readonly ChannelName[];
  /** Whether a run is about to begin with it. */
  readonly isBeginning: () => boolean;
  /** Called when a run has taken it, before anybody else knows. */
  readonly onTaken: (run: RunningRun) => void;
  /** Called when `run` did not take it, so it goes on waiting. */
  readonly onRefused: (run: RunningRun) => void;
  /** Asked for when it is about to be stored. */
  readonly storeIn: () => Steerer['storeIn'];
}): Steerer {
  const { event, channels, isBeginning, onTaken, onRefused, storeIn } = own;
  const taken = Deferred.makeUnsafe<RunningRun | undefined>();
  const followers: Array<(run: RunningRun) => (isStored: boolean) => void> = [];
  /** Where it is on its way to, and who is to be told whether it got there. */
  let moving:
    | {
        readonly into: RunningRun;
        readonly told: Array<(isStored: boolean) => void>;
        readonly isSettled: Deferred.Deferred<void>;
      }
    | undefined;
  let isTaken = false;
  return {
    event,
    channels,
    answeredBy: undefined,
    isFree: () => !moving && !Deferred.isDoneUnsafe(taken) && !isBeginning(),
    isMoving: (runId) =>
      moving !== undefined && (runId === undefined || moving.into.meta.runId === runId),
    settled: Effect.suspend(() => (moving ? Deferred.await(moving.isSettled) : Effect.void)),
    moveInto: (run) => {
      const move = {
        into: run,
        told: followers.map((follow) => follow(run)),
        isSettled: Deferred.makeUnsafe<void>(),
      };
      moving = move;
      return (isStored) => {
        if (moving !== move) return;
        moving = undefined;
        isTaken = isStored;
        for (const tell of move.told) tell(isStored);
        if (isStored) {
          onTaken(run);
          Deferred.doneUnsafe(taken, Exit.succeed(run));
        } else onRefused(run);
        Deferred.doneUnsafe(move.isSettled, Exit.void);
      };
    },
    onMove: (follow) => {
      followers.push(follow);
      if (moving) moving.told.push(follow(moving.into));
    },
    isTaken: () => isTaken,
    get storeIn() {
      return storeIn();
    },
    taken: Deferred.await(taken),
    close: () => {
      Deferred.doneUnsafe(taken, Exit.succeed(undefined));
    },
  };
}

/** An event that an agent has taken before it was published. */
export type TakenEvent = {
  /** As it is published in the agent's run. */
  readonly envelope: Envelope;
  /** Publishes it there; calls `onStored` once it is stored. To be carried out in the run's outbox. */
  readonly publish: (onStored: () => void) => Effect.Effect<void>;
  /** Gives it back, for when that will never be. `false` once it is on its way to the store. */
  readonly drop: () => boolean;
};

/** An event that is on its way into a run where an agent has time for it. */
type Arriving = Pick<TakenEvent, 'envelope' | 'drop'> & {
  readonly listeners: readonly AttachedAgent[];
  isStored: boolean;
};

/** Has the runs that go on in the conversation of `meta` take what waits there. */
export function offerIn(registry: RunRegistry, { contextId, principalId }: EventMeta): void {
  for (const running of registry.all()) {
    if (running.meta.contextId !== contextId || running.principalId !== principalId) continue;
    internalsOf(running.plane).offerTo(running.meta.runId);
  }
}

/** What the runs of a plane have to do with the events that steer them. */
export type PlaneSteering = {
  /**
   * Publishes in the run what waits for it in its conversation, as far as the agents have time for
   * it. To be called whenever that may have changed: it does nothing where nobody steers.
   */
  readonly offer: (run: RunRecord) => void;
  /** What waits that `agent` listens to and `wants`: in the order it came. */
  readonly waiting: (agent: AttachedAgent, run: RunRecord, wants: Wants) => readonly Envelope[];
  /** Takes it. */
  readonly take: (agent: AttachedAgent, run: RunRecord, wants: Wants) => readonly TakenEvent[];
};

export function createPlaneSteering(own: {
  readonly agents: ReadonlySet<AttachedAgent>;
  readonly registry: RunRegistry;
  readonly places: () => RunPlaces;
  readonly accept: (envelope: Envelope, sentAs: string) => AcceptedPublish;
  readonly stamp: (envelope: Envelope) => Envelope;
  /** Publishes in a run that goes on, as what its own agents emit; `takenBy` does not get it. */
  readonly publish: (
    channels: readonly ChannelName[],
    envelope: Envelope,
    options: {
      readonly onStored: () => void;
      readonly takenBy: AttachedAgent | undefined;
      readonly storeIn: Steerer['storeIn'];
    },
  ) => Effect.Effect<boolean>;
  /** Whether anything can still be published in the run. From then on `enqueue` takes it. */
  readonly isOpen: (run: RunRecord) => boolean;
  readonly enqueue: (run: RunRecord, effect: Effect.Effect<void>) => boolean;
  /** Names of the events that end the run. */
  readonly endsOn: (run: RunRecord) => readonly string[];
  /** The run has used up its budget: no agent begins anything in it, and it is about to end. */
  readonly isSpent: (run: RunRecord) => boolean;
}): PlaneSteering {
  const { agents, registry, places, accept, stamp, publish, isOpen, enqueue, endsOn, isSpent } =
    own;
  /** The agents of a run that are about to get an event, and how many. They have no time for more. */
  const reserved = new WeakMap<RunRecord, Map<AttachedAgent, number>>();
  const reserve = (run: RunRecord, agent: AttachedAgent, delta: number): void => {
    const ofRun = reserved.get(run) ?? new Map<AttachedAgent, number>();
    reserved.set(run, ofRun.set(agent, (ofRun.get(agent) ?? 0) + delta));
  };

  /**
   * For each run the events that others have time for, until all have them. An agent at work may want
   * one before it is in its mailbox: once that is empty, the agent may end the run.
   */
  const arriving = new WeakMap<RunRecord, Set<Arriving>>();
  const arrivingFor = (agent: AttachedAgent, run: RunRecord, wants: Wants): Arriving[] =>
    [...(arriving.get(run) ?? [])].filter(
      ({ envelope, listeners }) =>
        wants(envelope) && listeners.includes(agent) && !agent.delivered.has(envelope),
    );

  /** For each run what gives back the events that are in its queue, the first one first. */
  const queued = new WeakMap<RunRecord, Set<() => void>>();

  const listenersOf = ({ event, channels }: Steerer): AttachedAgent[] =>
    [...agents].filter(
      (agent) =>
        hears(agent, event.name) && channels.some((channel) => agent.subscribedTo.has(channel)),
    );

  /**
   * Those that wait and could go on in the run, or are on their way into it, unless it is over or a
   * part of another one: up to one that may have its turn somewhere else, or those after it would
   * come before it.
   */
  const lineFor = (run: RunRecord): readonly Steerer[] => {
    const { place, owner, contextId, outcome } = run;
    if (!place || outcome || place.slot === 'none' || !place.ref() || isSpent(run)) return [];
    const key = storeKeyOf({ contextId: contextId as string, principalId: owner?.principalId });
    const waiting = places().steerersIn(key);
    const isElsewhere = (it: Steerer): boolean => !it.isFree() && !it.isMoving(run.runId);
    const end = waiting.findIndex(isElsewhere);
    return waiting.slice(0, end < 0 ? undefined : end);
  };

  /** For each run the ids of the events that it has, once something waits for it. */
  const had = new WeakMap<RunRecord, Set<string | undefined>>();
  const idsIn = (run: RunRecord): Set<string | undefined> => {
    const known = had.get(run);
    if (known) return known;
    const earlier = (run.resumed?.work.log ?? []).map(({ meta }) => meta.eventId);
    const ids = new Set([run.start?.id, ...earlier]);
    had.set(run, ids);
    return ids;
  };
  /**
   * After a crash the end of a detached run may be told more than once: by a process that takes over,
   * and by one that stood still meanwhile. A run gets it once.
   */
  const isIn = (run: RunRecord, { event, storeIn }: Steerer): boolean =>
    storeIn !== undefined && idsIn(run).has(event.meta.eventId);

  /** Those of the line that nobody has, each event once. */
  const waitingFor = (run: RunRecord): readonly Steerer[] => {
    const seen = new Set<string | undefined>();
    return lineFor(run).filter((steerer) => {
      const { eventId } = steerer.event.meta;
      const isAgain = isIn(run, steerer) || seen.has(eventId);
      seen.add(eventId);
      return !isAgain && steerer.isFree();
    });
  };

  /**
   * Tells who comes with an event that the run has already that it is there. Once: when the store does
   * not take that, it says so when the run is over and they have their turn.
   */
  const answered = new WeakSet<Steerer>();
  const answerRepeated = (run: RunRecord): void => {
    const running = registry.find(run.runId, run.owner?.principalId);
    for (const steerer of lineFor(run)) {
      if (!running || !steerer.isFree() || !isIn(run, steerer) || answered.has(steerer)) continue;
      answered.add(steerer);
      const settle = steerer.moveInto(running);
      steerer.storeIn?.(run.place as RunPlace).then(
        () => settle(true),
        () => settle(false),
      );
    }
  };

  /** Whether the runtime publishes events of this name, or one of the agents. */
  const mayCome = (name: string): boolean =>
    isReservedEventName(name) || [...agents].some(({ emitDefs }) => emitDefs.has(name));

  /**
   * True while something goes on in the run, besides the `own` steps of the event, of which an answer
   * may come: one that ends the run before an agent that has time is done with the event, or that
   * somebody takes for the answer to something else. An event nobody listens to is only to be kept.
   */
  const isTooEarly = (run: RunRecord, steerer: Steerer, own = 0): boolean => {
    if (run.pending <= own || listenersOf(steerer).length === 0) return false;
    const awaited = [steerer, ...run.awaiting].flatMap(({ answeredBy }) => [...(answeredBy ?? [])]);
    return [...endsOn(run), ...awaited].some(mayCome);
  };

  /** `event` as one of the run; `undefined` when the plane does not take it. */
  const asEventOf = ({ meta, parent }: RunningRun, event: Envelope): Envelope | undefined => {
    const { parentRunId: _, ...own } = event.meta;
    const sentAs = own.runId;
    const envelope: Envelope = {
      ...event,
      meta: { ...own, ...meta, sentAs, ...(parent && { parentRunId: parent.runId }) },
    };
    // The runtime's own are as it made them.
    if (isReservedEventName(event.name)) return stamp(envelope);
    const accepted = accept(envelope, sentAs);
    return Result.isSuccess(accepted) ? stamp(accepted.success) : undefined;
  };

  /** `takenBy`: the agent of the run that has it already. */
  const move = (
    steerer: Steerer,
    run: RunRecord,
    takenBy?: AttachedAgent,
  ): TakenEvent | undefined => {
    const running = registry.find(run.runId, run.owner?.principalId);
    const envelope = running && asEventOf(running, steerer.event);
    if (!running || !envelope) return undefined;
    const settle = steerer.moveInto(running);
    const queue = queued.get(run) ?? new Set();
    queued.set(run, queue);
    // Whoever drops the queue calls it. Once the event is on its way it is the store that knows.
    const drop = (): boolean => {
      run.unstored.delete(drop);
      const isWaiting = queue.delete(drop);
      if (isWaiting) settle(false);
      return isWaiting;
    };
    run.unstored.add(drop);
    queue.add(drop);
    return {
      envelope,
      publish: (onStored) =>
        Effect.suspend(() => {
          // Nobody would get it there. What an agent has taken after it goes back as well, as when
          // the run had ended by then: it would come first otherwise.
          if (!takenBy && isSpent(run)) for (const giveBack of [...queue]) giveBack();
          // Something else has begun since. The run goes on, and who has taken what came after it too.
          if (!takenBy && isTooEarly(run, steerer, 1)) drop();
          if (!queue.delete(drop)) return Effect.void;
          run.unstored.delete(drop);
          const stored = (): void => {
            if (!isReport(envelope)) run.isForReports = false;
            idsIn(run).add(envelope.meta.eventId);
            settle(true);
            onStored();
          };
          // On its own: the store may take it although the run is over before it says so.
          const { channels, storeIn } = steerer;
          return publish(channels, envelope, { onStored: stored, takenBy, storeIn }).pipe(
            Effect.ensuring(Effect.sync(() => settle(false))),
            Effect.forkDetach({ startImmediately: true }),
            Effect.flatMap(Fiber.join),
            Effect.asVoid,
          );
        }),
      drop,
    };
  };

  const offer = (run: RunRecord): void => {
    // Before the event it begins with, an agent only seems to have time.
    if (!places().areSteered() || !run.start?.isDelivered) return;
    answerRepeated(run);
    let isHeldBack = false;
    for (const steerer of waitingFor(run)) {
      const listeners = listenersOf(steerer);
      const free = listeners.filter((agent) =>
        hasTime(agent, run, reserved.get(run)?.get(agent) ?? 0),
      );
      // One that nobody listens to is only to be kept: there is nothing to wait for.
      if (listeners.length > 0) {
        if (free.length === 0) continue;
        // And with it all that came after it, which would come first otherwise.
        isHeldBack ||= isTooEarly(run, steerer);
        if (isHeldBack) continue;
      }
      if (!isOpen(run)) return;
      const moving = move(steerer, run);
      if (!moving) continue;
      for (const agent of free) reserve(run, agent, 1);
      const coming = arriving.get(run) ?? new Set();
      const event: Arriving = {
        envelope: moving.envelope,
        listeners,
        isStored: false,
        drop: () => moving.drop() && coming.delete(event),
      };
      arriving.set(run, coming.add(event));
      const publishing = moving
        .publish(() => {
          event.isStored = true;
        })
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              coming.delete(event);
              for (const agent of free) reserve(run, agent, -1);
              // They may be done with it already.
              offer(run);
            }),
          ),
        );
      if (!enqueue(run, publishing)) moving.drop();
    }
  };

  const forAgent = (agent: AttachedAgent, run: RunRecord, wants: Wants): readonly Steerer[] =>
    places().areSteered()
      ? waitingFor(run).filter(
          (steerer) => wants(steerer.event) && listenersOf(steerer).includes(agent),
        )
      : [];

  /** Takes one that the store has or is asked to keep. By the turn of `publish` that is over. */
  const takeArriving = (agent: AttachedAgent, event: Arriving): TakenEvent => {
    agent.delivered.add(event.envelope);
    return {
      envelope: event.envelope,
      publish: (onStored) =>
        Effect.sync(() => {
          if (event.isStored) onStored();
        }),
      drop: event.drop,
    };
  };

  return {
    offer,
    waiting: (...wanted) => [
      ...arrivingFor(...wanted).map(({ envelope }) => envelope),
      ...forAgent(...wanted).map(({ event }) => event),
    ],
    take: (agent, run, wants) => {
      // The others get it where this one takes it, unless it has a place in the run already.
      const placed = arrivingFor(agent, run, wants).filter((event) => !event.drop());
      return [
        ...placed.map((event) => takeArriving(agent, event)),
        ...forAgent(agent, run, wants).flatMap((steerer) => move(steerer, run, agent) ?? []),
      ];
    },
  };
}
