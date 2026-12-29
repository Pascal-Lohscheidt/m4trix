import { Effect } from 'effect';
import { InvalidEventError, type ValidationIssue } from '../validation.js';
import type { AgentNetwork } from './agent-network.js';
import type { EventMeta } from './agent-network-event.js';
import { isTagged } from '../tagged.js';
import { ChannelName } from './channel.js';
import type { DetachedOrigin } from './detached-runs.js';
import type { Envelope } from './envelope.js';
import type { OnMessage } from './ownership.js';
import { runStreams } from './plane-internals.js';
import { publishIntoRun, replyChannelOf } from './run-control.js';
import type { RunData } from './run-data.js';
import type { RunCancelledPayload } from './run-lifecycle.js';
import type { RunPlaces } from './run-places.js';
import type { RunningRun } from './run-registry.js';
import type { SentStarts } from './sent-starts.js';
import { isFencedError } from './stores/run-ledger.js';

/**
 * What a process sends to a run that goes on in another one (`RunLedger.send`). The process that has
 * the run gets it with its next sign of life (see `Ownership`), does what it says, and acknowledges
 * it. Each has an id of its own, so one that comes twice does nothing twice.
 *
 * Another version of the app, or of this package, may read it: so change what is here only by adding
 * to it, or with a new `version`.
 */
export type RunRequest = CancelRequest | EventRequest | ReadRequest | StartRequest;

/**
 * End the run, or one that waits there. With `interrupted` everything in its conversation, as
 * somebody wants to begin something new there.
 */
export type CancelRequest = {
  readonly version: 1;
  readonly kind: 'cancel';
  readonly runId: string;
  readonly reason: RunCancelledPayload['reason'];
};

/** Publish an event in the run, whose `eventId` is then the id of the message. */
export type EventRequest = {
  readonly version: 1;
  readonly kind: 'event';
  readonly name: string;
  /** Encoded with the schema of the event. */
  readonly payload: unknown;
  /** Where it is published. An answer goes to the main channel, if that takes it. */
  readonly channel?: string;
  /** What it says of itself, besides whose event it is. */
  readonly meta: Partial<EventMeta>;
  /** Only publish it when an `ask` of the run takes it as its answer. The note says so. */
  readonly isReply: boolean;
};

/** Somebody reads the run in the process that says so, which counts as a reader `forMs` long. */
export type ReadRequest = {
  readonly version: 1;
  readonly kind: 'read';
  readonly forMs: number;
};

/**
 * An event that steers (`whenBusy: 'steer'`): the run it waits for may take it. If that does not, it
 * begins a run of its own, in whichever process is first. The id of the message is that of the event.
 */
export type StartRequest = {
  readonly version: 1;
  readonly kind: 'start';
  /** As that run would begin with it, all its ids included; the payload encoded with its schema. */
  readonly event: Pick<Envelope, 'name' | 'meta' | 'payload'>;
  /** Where it is published. */
  readonly channels: readonly string[];
  /** What the ledger is to know of that run. */
  readonly data: RunData;
  readonly idempotencyKey?: string;
  /** Somebody waits for its answer: the first event `until` of the run that has it. */
  readonly isAwaited?: true;
  /** For the report of a detached run: where that was begun. */
  readonly report?: DetachedOrigin;
};

/** What became of an answer: noted for the run by its process, or by the one that gave up waiting. */
export type ReplyNote = {
  readonly isTaken: boolean;
  /** Why the event is none that can be published. */
  readonly issues?: readonly ValidationIssue[];
};

/** The id of the note about the answer that was sent with the message `id`. */
export const replyNoteOf = (id: string): string => `reply:${id}`;

export const cancelRequest = (
  runId: string,
  reason: RunCancelledPayload['reason'],
): CancelRequest => ({ version: 1, kind: 'cancel', runId, reason });

export const eventRequest = (
  event: Omit<EventRequest, 'version' | 'kind' | 'isReply'>,
  isReply: boolean,
): EventRequest => ({ version: 1, kind: 'event', ...event, isReply });

export const readRequest = (forMs: number): ReadRequest => ({ version: 1, kind: 'read', forMs });

const KINDS: readonly unknown[] = ['cancel', 'event', 'read', 'start'] satisfies Array<
  RunRequest['kind']
>;

/** What `body` asks for; `undefined` for what this version does not know, which it leaves alone. */
export function requestOf(body: unknown): RunRequest | undefined {
  const { version, kind } = (body ?? {}) as Partial<RunRequest>;
  return version === 1 && KINDS.includes(kind) ? (body as RunRequest) : undefined;
}

/** Does what other processes ask of the runs of a plane. */
export type RunReceiver = {
  /**
   * `message` was sent to `running`. Calls `done` when it need not come again. What is done with the
   * end of the run, or was too late for it, is left: so who sent it is told that it was not heard.
   * All that comes once the run is handed over is left as well: to the next process.
   */
  readonly receive: (
    message: Parameters<OnMessage>[0],
    running: RunningRun,
    done: Parameters<OnMessage>[1],
  ) => void;
};

export function createRunReceiver(own: {
  readonly network: AgentNetwork;
  readonly places: () => Pick<RunPlaces, 'interrupt'>;
  /** What begins runs with events that steer. */
  readonly starts: SentStarts;
  /** How long it waits before it tells the store something again. */
  readonly beatMs: number;
  readonly logger: { readonly warn: (message: string, details?: Record<string, unknown>) => void };
}): RunReceiver {
  const { network, places, starts, beatMs, logger } = own;

  const cancel = (
    { runId, reason }: CancelRequest,
    of: RunningRun,
    done: Parameters<OnMessage>[1],
  ): void => {
    const { principalId } = of;
    const running = network.getRunRegistry().find(runId, principalId);
    if (!running || running.run.outcome()) return;
    // Until the store has the end, whoever goes on with the run has to know that it is to end.
    done({ withEnd: runId === of.meta.runId });
    if (reason === 'interrupted') places().interrupt({ ...running.meta, principalId });
    else Effect.runFork(running.run.cancel(reason));
  };

  /** Notes what became of an answer, and resolves with what counts: somebody may have given up. */
  const noteReply = async (
    { run, place }: RunningRun,
    id: string,
    note: ReplyNote,
  ): Promise<ReplyNote> => {
    while (place && !run.outcome()) {
      try {
        return (await place.note(replyNoteOf(id), note)) as ReplyNote;
      } catch (error) {
        if (isFencedError(error)) break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, beatMs));
    }
    return { isTaken: false };
  };

  const publish = async (
    id: string,
    request: EventRequest,
    running: RunningRun,
    done: () => void,
  ): Promise<void> => {
    const { name, payload, channel, meta, isReply } = request;
    const { run } = running;
    let release = (): void => {};
    /** Whether an `ask` waits for it, and whoever sent it still wants it to have it. */
    const isWanted = async (event: Envelope): Promise<boolean> => {
      if (!run.takeAnswer(event)) {
        // A process before this one may have said that it is taken, and that counts. Of a run that is
        // handed over nothing is noted: the next one is asked.
        return (await noteReply(running, id, { isTaken: false })).isTaken;
      }
      // Who sent it may be told so before this process is: the run is not over without it then.
      release = run.hold();
      const { isTaken } = await noteReply(running, id, { isTaken: true });
      if (!isTaken) run.returnAnswer(id);
      return isTaken;
    };
    try {
      const isPublished = await publishIntoRun(
        running,
        isReply || channel === undefined ? replyChannelOf(network, name) : ChannelName(channel),
        { name, payload },
        { ...meta, eventId: id },
        { isWire: true, ...(isReply && { isWanted }) },
      );
      if (isPublished || (!isReply && !run.isHandedOver())) done();
    } catch (error) {
      if (!isReply) {
        logger.warn(`[m4trix] refused ${name}, which another process has sent: ${String(error)}`, {
          event: name,
          runId: running.meta.runId,
        });
        done();
        return;
      }
      const issues =
        isTagged<InvalidEventError>(error, 'InvalidEventError')
          ? error.issues
          : [{ path: '', message: String(error) }];
      // A process before this one may have promised it to an ask.
      run.returnAnswer(id);
      await noteReply(running, id, { isTaken: false, issues });
    } finally {
      release();
    }
  };

  return {
    receive: ({ id, body }, running, done) => {
      if (running.run.isHandedOver()) return;
      const request = requestOf(body);
      if (request?.kind === 'cancel') {
        const act = (): void => cancel(request, running, done);
        // It may have come with the event of that run, which is not in line yet.
        if (!starts.afterBegin(request.runId, act)) act();
      }
      if (request?.kind === 'event') void publish(id, request, running, done);
      if (request?.kind === 'read') {
        runStreams(running.plane).readElsewhere(running.meta.runId, request.forMs);
        done();
      }
      if (request?.kind === 'start') starts.begin(request, running.meta.runId, done);
    },
  };
}
