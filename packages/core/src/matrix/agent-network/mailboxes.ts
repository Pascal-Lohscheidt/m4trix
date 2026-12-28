import { Cause, Deferred, Effect, Exit, Queue } from 'effect';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetricHandler } from '../metrics.js';
import { type AttachedAgent, forkForAgent } from './attached-agent.js';
import type { ChannelName } from './channel.js';
import type { Envelope } from './envelope.js';
import { beginWork, finishWork, type Outbox, type RunRecord } from './run-records.js';

export type MailboxEntry = {
  readonly envelope: Envelope;
  /** The subscribed channel the event arrived on. */
  readonly channel: ChannelName;
  readonly transient: boolean;
};

/**
 * The events one agent has yet to handle in one run, in order. A single worker fiber drains
 * it while it is non-empty, so the agent handles one event of the run at a time.
 */
export type Mailbox = {
  readonly entries: MailboxEntry[];
  /** Publishers waiting for room; woken whenever an entry leaves. */
  readonly waiting: Set<Deferred.Deferred<void>>;
  working: boolean;
};

type MailboxesOptions = {
  /** Bound of each per-(agent, run) mailbox. */
  readonly capacity: number;
  /** Handles one entry: the agent's invocation, failures included. */
  readonly handle: (
    agent: AttachedAgent,
    run: RunRecord,
    entry: MailboxEntry,
  ) => Effect.Effect<void>;
  readonly logger: Required<NetworkLogger>;
  readonly metric: NetworkMetricHandler | undefined;
};

/**
 * Puts `entry` into the agent's mailbox for the run. When the mailbox is full, a transient
 * event replaces the oldest buffered transient event (or is dropped when there is none); a
 * durable one waits for room when `waitForRoom` is set, and is queued beyond the bound
 * otherwise. Only the wait for room is interruptible, so a mailbox marked as worked on always
 * gets its worker.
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
  const { capacity, handle, logger, metric } = options;

  /** Runs the agent on the mailbox's events one by one; stops (and lets go) once it is empty. */
  const drainMailbox = (
    agent: AttachedAgent,
    run: RunRecord,
    mailbox: Mailbox,
  ): Effect.Effect<void> => {
    const next = Effect.sync(() => {
      const entry = mailbox.entries.shift();
      if (entry) {
        wakeWaiting(mailbox);
      } else {
        mailbox.working = false;
        if (run.mailboxes.get(agent.agentId) === mailbox) run.mailboxes.delete(agent.agentId);
      }
      return entry;
    });
    const loop = (): Effect.Effect<void> =>
      Effect.flatMap(next, (entry) =>
        entry === undefined
          ? Effect.void
          : handle(agent, run, entry).pipe(
              Effect.ensuring(finishWork(run)),
              Effect.andThen(Effect.suspend(loop)),
            ),
      );
    return loop();
  };

  /** Creates the run's outbox and its drain fiber in the agents' scope on first use. */
  const ensureOutbox = (run: RunRecord, agent: AttachedAgent): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (run.outbox) return Effect.void;
      const outbox = Effect.runSync(Queue.unbounded<Effect.Effect<void>>());
      run.outbox = outbox;
      return forkForAgent(agent, drainOutbox(outbox, logger));
    });

  const offer: OfferToMailbox = (agent, run, entry, waitForRoom) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (run.outcome) return Effect.void;
        let mailbox = run.mailboxes.get(agent.agentId);
        if (!mailbox) {
          mailbox = { entries: [], waiting: new Set(), working: false };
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
        if (mailbox.working) return Effect.void;
        mailbox.working = true;
        return ensureOutbox(run, agent).pipe(
          Effect.andThen(forkForAgent(agent, drainMailbox(agent, run, mailbox))),
        );
      }),
    );

  return offer;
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

function wakeWaiting(mailbox: Mailbox): void {
  for (const room of mailbox.waiting) Deferred.doneUnsafe(room, Exit.void);
  mailbox.waiting.clear();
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
