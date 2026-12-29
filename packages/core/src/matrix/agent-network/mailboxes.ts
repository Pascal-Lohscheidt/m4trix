import { Cause, Deferred, Effect, Exit, Queue } from 'effect';
import type { Wants } from '../inbox.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetricHandler } from '../metrics.js';
import { type AttachedAgent, forkForAgent } from './attached-agent.js';
import type { ChannelName } from './channel.js';
import type { Envelope } from './envelope.js';
import { beginWork, endWork, type Outbox, type RunRecord } from './run-records.js';
import { LONG_WAIT, watchForAskedBack } from './stuck-wait.js';

export type MailboxEntry = {
  readonly envelope: Envelope;
  /** The subscribed channel the event arrived on. */
  readonly channel: ChannelName;
  readonly transient: boolean;
};

/**
 * The events one agent has yet to handle in one run, in order. Worker fibers drain it while it is
 * non-empty: one, so the agent handles one event of the run at a time, or up to its `parallel`.
 */
export type Mailbox = {
  readonly entries: MailboxEntry[];
  /** Publishers waiting for room; woken whenever an entry leaves. */
  readonly waiting: Set<Deferred.Deferred<void>>;
  workers: number;
  /** Done once the invocation of the entry taken last has begun; only kept with several workers. */
  lastBegun: Deferred.Deferred<void> | undefined;
};

/**
 * Makes the invocations of several workers begin in the order of their events, whatever comes
 * before each (a tracer that takes its time).
 */
export type Turn = {
  /** Done once the invocation of the event before this one has begun, or never will. */
  readonly before: Effect.Effect<void>;
  readonly begun: () => void;
};

type MailboxesOptions = {
  /** Bound of each per-(agent, run) mailbox. */
  readonly capacity: number;
  /** Handles one entry: the agent's invocation, failures included. */
  readonly handle: (
    agent: AttachedAgent,
    run: RunRecord,
    entry: MailboxEntry,
    /** With several workers only: one worker is always in order. */
    turn: Turn | undefined,
  ) => Effect.Effect<void>;
  /** Called when an agent has less to do in a run than it may, before that is over for it. */
  readonly onTime: (run: RunRecord) => void;
  /** Whether one of the agents emits events of this name. */
  readonly isEmitted: (eventName: string) => boolean;
  readonly logger: Required<NetworkLogger>;
  readonly metric: NetworkMetricHandler | undefined;
};

/**
 * Puts `entry` into the agent's mailbox for the run. When the mailbox is full, a transient
 * event replaces the oldest buffered transient event (or is dropped when there is none); a
 * durable one waits for room when `waitForRoom` is set, and is queued beyond the bound
 * otherwise. Only the wait for room is interruptible, so a worker counted for a mailbox always
 * gets to work.
 *
 * Events the run's own agents emit never wait: their emits are already buffered in the run's
 * outbox, and an outbox waiting on one agent's mailbox would hold back every other delivery of
 * the run, including the reply that agent may be awaiting (`ask`). The run's event
 * cap (`maxEvents`) bounds how far a mailbox can grow that way.
 */
export type OfferToMailbox = (
  agent: AttachedAgent,
  run: RunRecord,
  entry: MailboxEntry,
  waitForRoom: boolean,
) => Effect.Effect<void>;

/** The mailboxes of a plane's agents, one per (agent, run): returns the way into them. */
export function createMailboxes(options: MailboxesOptions): OfferToMailbox {
  const { capacity, handle, onTime, isEmitted, logger, metric } = options;

  /**
   * One worker: runs the agent on the mailbox's events one by one, and stops once it is empty. The
   * last one to stop lets go of the mailbox.
   */
  const drainMailbox = (
    agent: AttachedAgent,
    run: RunRecord,
    mailbox: Mailbox,
  ): Effect.Effect<void> => {
    let isDone = false;
    /** In one step: whoever has something for the agent finds it at work, or with time for it. */
    const stop = (): void => {
      isDone = true;
      mailbox.workers--;
      if (mailbox.workers === 0 && run.mailboxes.get(agent.agentId) === mailbox) {
        run.mailboxes.delete(agent.agentId);
      }
      onTime(run);
    };
    /** Takes an entry to handle, with its turn: so turns are in the order of the events. */
    const next = Effect.sync((): Effect.Effect<void> | undefined => {
      const entry = mailbox.entries.shift();
      if (!entry) {
        stop();
        return undefined;
      }
      wakeWaiting(mailbox);
      if (agent.parallel === 1) return handle(agent, run, entry, undefined);
      const turn = takeTurn(mailbox);
      return handle(agent, run, entry, turn).pipe(Effect.ensuring(Effect.sync(turn.begun)));
    });
    const finish = Effect.sync(() => {
      // Before the run may be over for lack of anything to do.
      if (mailbox.entries.length === 0) stop();
      endWork(run);
    });
    const loop = (): Effect.Effect<void> =>
      Effect.flatMap(next, (handling) =>
        handling === undefined
          ? Effect.void
          : handling.pipe(
              Effect.ensuring(finish),
              Effect.andThen(Effect.suspend(() => (isDone ? Effect.void : loop()))),
            ),
      );
    return loop();
  };

  /** To be called when `entry` has to wait for an agent that is busy with as many as it may be. */
  const watchForStuck = (
    { agentId, parallel }: AttachedAgent,
    run: RunRecord,
    { entries }: Mailbox,
    { envelope }: MailboxEntry,
  ): void =>
    watchForAskedBack({
      run,
      agentId,
      event: envelope,
      waiting: () => entries.map((entry) => entry.envelope),
      isEmitted,
      onStuck: ({ request, event }) =>
        logger.warn(
          `[m4trix] agent "${agentId}" may be waiting for itself: it asked with "${request}", and ` +
            `"${event}", which came of that, has waited ${LONG_WAIT / 1_000} seconds for it. With ` +
            `.parallel(${parallel}) it handles nothing else of the run until it has its answer: ` +
            `allow more, or let another agent handle "${event}"`,
          { agentId, event, runId: envelope.meta.runId },
        ),
    });

  const offer: OfferToMailbox = (agent, run, entry, waitForRoom) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (run.outcome) return Effect.void;
        let mailbox = run.mailboxes.get(agent.agentId);
        if (!mailbox) {
          mailbox = { entries: [], waiting: new Set(), workers: 0, lastBegun: undefined };
          run.mailboxes.set(agent.agentId, mailbox);
        }

        if (mailbox.entries.length >= capacity && (entry.transient || waitForRoom)) {
          if (entry.transient) {
            const oldest = mailbox.entries.findIndex((e) => e.transient);
            if (oldest >= 0) {
              mailbox.entries.splice(oldest, 1);
              mailbox.entries.push(entry);
            }
            return Effect.void;
          }
          const room = Deferred.makeUnsafe<void>();
          mailbox.waiting.add(room);
          const waiting = mailbox.waiting;
          // Retry from scratch: the mailbox may be gone (drained or closed) by then.
          return restore(Deferred.await(room)).pipe(
            Effect.ensuring(Effect.sync(() => waiting.delete(room))),
            Effect.andThen(offer(agent, run, entry, waitForRoom)),
          );
        }

        mailbox.entries.push(entry);
        metric?.({
          name: 'm4trix.mailbox.depth',
          kind: 'histogram',
          unit: '{event}',
          value: mailbox.entries.length,
          attributes: { agentId: agent.agentId },
        });
        beginWork(run);
        if (mailbox.workers >= agent.parallel) {
          watchForStuck(agent, run, mailbox, entry);
          return Effect.void;
        }
        mailbox.workers++;
        return ensureOutbox(run, agent, logger).pipe(
          Effect.andThen(forkForAgent(agent, drainMailbox(agent, run, mailbox))),
        );
      }),
    );

  return offer;
}

/** Creates the run's outbox and its drain fiber on first use. `agent`: any one, they share a scope. */
export const ensureOutbox = (
  run: RunRecord,
  agent: AttachedAgent,
  logger: Required<NetworkLogger>,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (run.outbox) return Effect.void;
    const outbox = Effect.runSync(Queue.unbounded<Effect.Effect<void>>());
    run.outbox = outbox;
    return forkForAgent(agent, drainOutbox(outbox, logger));
  });

/**
 * Whether the agent has less to do in the run than it may do at once, with `more` events on their
 * way to it.
 */
export const hasTime = (agent: AttachedAgent, run: RunRecord, more: number): boolean =>
  (run.mailboxes.get(agent.agentId)?.workers ?? 0) + more < agent.parallel;

/** The events in its mailbox that the agent `wants`. */
export const waitingInMailbox = (agent: AttachedAgent, run: RunRecord, wants: Wants): Envelope[] =>
  (run.mailboxes.get(agent.agentId)?.entries ?? []).flatMap(({ envelope }) =>
    wants(envelope) ? [envelope] : [],
  );

/** Takes the events of its mailbox that the agent `wants`: it handles them now. */
export function takeFromMailbox(agent: AttachedAgent, run: RunRecord, wants: Wants): Envelope[] {
  const mailbox = run.mailboxes.get(agent.agentId);
  if (!mailbox) return [];
  const taken = mailbox.entries.filter(({ envelope }) => wants(envelope));
  if (taken.length === 0) return [];
  const left = mailbox.entries.filter((entry) => !taken.includes(entry));
  mailbox.entries.splice(0, mailbox.entries.length, ...left);
  for (const _ of taken) endWork(run);
  wakeWaiting(mailbox);
  return taken.map(({ envelope }) => envelope);
}

/**
 * Puts events at the front of its mailbox, for an agent that is at work: it handles them next, before
 * all that waits.
 */
export function returnToMailbox(
  { agentId, subscribedTo }: AttachedAgent,
  run: RunRecord,
  events: ReadonlyArray<{
    readonly envelope: Envelope;
    readonly channels?: readonly string[] | undefined;
  }>,
): void {
  const mailbox = run.mailboxes.get(agentId);
  if (!mailbox) return;
  const entries = events.map(({ envelope, channels = [] }): MailboxEntry => {
    const channel = channels.find((it) => subscribedTo.has(it as ChannelName)) as ChannelName;
    return { envelope, channel, transient: false };
  });
  mailbox.entries.unshift(...entries);
  for (const _ of entries) beginWork(run);
}

/** Drops the run's queued events and releases publishers waiting for mailbox room. */
export function closeMailboxes(run: RunRecord): void {
  for (const mailbox of run.mailboxes.values()) {
    run.pending -= mailbox.entries.length;
    mailbox.entries.length = 0;
    wakeWaiting(mailbox);
  }
  run.mailboxes.clear();
}

function takeTurn(mailbox: Mailbox): Turn {
  const [previous, begun] = [mailbox.lastBegun, Deferred.makeUnsafe<void>()];
  mailbox.lastBegun = begun;
  return {
    before: previous ? Deferred.await(previous) : Effect.void,
    begun: () => {
      Deferred.doneUnsafe(begun, Exit.void);
    },
  };
}

function wakeWaiting(mailbox: Mailbox): void {
  const waiting = [...mailbox.waiting];
  // First: who finds no room goes on at once, and waits again.
  mailbox.waiting.clear();
  for (const room of waiting) Deferred.doneUnsafe(room, Exit.void);
}

/** Runs queued effects in order. A defect in one is logged and does not stop the drain. */
const drainOutbox = (outbox: Outbox, logger: Required<NetworkLogger>): Effect.Effect<never> =>
  Effect.forever(
    Queue.take(outbox).pipe(
      Effect.flatMap((effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.sync(() => {
                  logger.error('[m4trix] failed to publish a queued event:', Cause.pretty(cause));
                }),
          ),
        ),
      ),
    ),
  );
