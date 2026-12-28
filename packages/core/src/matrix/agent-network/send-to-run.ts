import { letGoOfTimer } from '../duration.js';
import { InvalidEventError } from '../validation.js';
import type { RunCancelledPayload } from './run-lifecycle.js';
import {
  cancelRequest,
  type EventRequest,
  eventRequest,
  type ReplyNote,
  replyNoteOf,
} from './run-messages.js';
import type { AgentNetworkStore, AgentNetworkStoreKey } from './stores/agent-network-store.js';
import { isFencedError, type RunLedger, type RunRecord } from './stores/run-ledger.js';

/**
 * What can be asked of a run that goes on in another process. Each of them rejects when the store does
 * not take the request, `reply` also when it does not say what came of it.
 */
export type RequestsToRun = {
  /**
   * Has the process of the run cancel it. Resolves with `true` once it is over by this, with `false`
   * when it was over before, or ended by itself. When that process says nothing, it resolves with
   * `true` after a few seconds: the store has the request, so the run ends when its process is back,
   * or when another one finds out that it is gone.
   */
  readonly cancel: (reason: RunCancelledPayload['reason']) => Promise<boolean>;
  /**
   * Has `event` published in the run. Resolves with `true` once the store has the request, with
   * `false` when the run is over.
   */
  readonly publish: (event: SentEvent) => Promise<boolean>;
  /**
   * Has `event` answer an `ask` of the run. Resolves with whether one took it, and with `false` when
   * nobody says so within a few seconds: then no ask takes it any more. An answer that was taken is
   * stored next; only a run that ends before that, or whose process is gone, lacks it. Rejects with
   * `InvalidEventError` when the process of the run knows better what the event looks like.
   */
  readonly reply: (event: SentEvent) => Promise<boolean>;
};

/** An event for a run elsewhere, in the form in which it is sent (see `EventPayloads.toSend`). */
export type SentEvent = Pick<EventRequest, 'name' | 'payload' | 'channel' | 'meta'>;

/** How often it is looked whether something was done: somebody waits for that. */
const LOOK_AGAIN_MS = 500;
/** For how many signs of life of the other process somebody waits. */
const BEATS_TO_ANSWER = 3;

export function createRequestsToRun(own: {
  readonly ledger: RunLedger;
  readonly store: Pick<AgentNetworkStore, 'readRun'>;
  readonly key: AgentNetworkStoreKey;
  readonly runId: string;
  /** The run as the ledger has it. One that nobody works on any more is ended first. */
  readonly find: () => Promise<RunRecord | undefined>;
  /** How often other processes give a sign of life, and get what was sent to their runs. */
  readonly beatMs: number;
  /** How long one may be silent before its runs are taken over. */
  readonly leaseMs: number;
  readonly isStopped: () => boolean;
}): RequestsToRun {
  const { ledger, store, key, runId, find, beatMs, leaseMs, isStopped } = own;

  /** Resolves with the id of the request, unless the run is over. */
  const send = async (body: unknown): Promise<string | undefined> => {
    const id = crypto.randomUUID();
    return (await ledger.send(key, runId, { id, body })) ? id : undefined;
  };

  /**
   * Has `look` look for something again and again, until it finds it. Resolves with `undefined` when
   * that takes too long. Nobody waits then any more, but with `goOn` it looks on for as long as a
   * lease, if the app is not stopped: when the process of the run is gone, somebody has to find that
   * out.
   */
  const lookFor = async <T>(
    look: () => Promise<T | undefined>,
    { goOn }: { readonly goOn: boolean },
  ): Promise<T | undefined> => {
    const until = Date.now() + leaseMs + beatMs;
    let isAwaited = true;
    const lookOn = async (): Promise<T | undefined> => {
      while (isAwaited || (goOn && Date.now() < until && !isStopped())) {
        try {
          const found = await look();
          if (found !== undefined) return found;
        } catch {
          // The store has the request. What came of it can be asked again.
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, isAwaited ? Math.min(LOOK_AGAIN_MS, beatMs) : beatMs);
          if (!isAwaited) letGoOfTimer(timer);
        });
      }
      return undefined;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        isAwaited = false;
        resolve(undefined);
      }, BEATS_TO_ANSWER * beatMs);
    });
    try {
      return await Promise.race([lookOn(), limit]);
    } finally {
      isAwaited = false;
      clearTimeout(timer);
    }
  };

  /** Whether the request `id` was dealt with in the run of `record`, which is over. */
  const wasHeard = async (record: RunRecord, id: string): Promise<boolean> =>
    // What nobody has heard is left there.
    !(await ledger.close(record)).some((message) => message.id === id);

  return {
    cancel: async (reason) => {
      const id = await send(cancelRequest(runId, reason));
      if (id === undefined) return false;
      const over = await lookFor(
        async () => {
          const record = await find();
          if (record?.open) return undefined;
          // Without one it went with its conversation.
          return { isByThis: record !== undefined && (await wasHeard(record, id)) };
        },
        { goOn: true },
      );
      // It ends as soon as somebody has read the request.
      return over?.isByThis ?? true;
    },

    publish: async (event) => (await send(eventRequest(event, false))) !== undefined,

    reply: async (event) => {
      const id = await send(eventRequest(event, true));
      if (id === undefined) return false;
      const noteId = replyNoteOf(id);
      let record: RunRecord | undefined;
      const look = async (): Promise<ReplyNote | undefined> => {
        record ??= await find();
        if (!record) return { isTaken: false };
        if (!record.open) {
          const isIn = async () =>
            (await store.readRun(key, runId)).some(({ meta }) => meta.eventId === id);
          return { isTaken: (await wasHeard(record, id)) || (await isIn()) };
        }
        try {
          return (await ledger.notes(record)).find((note) => note.id === noteId)
            ?.value as ReplyNote;
        } catch (error) {
          // It is over, or another process has it.
          if (isFencedError(error)) record = undefined;
          return undefined;
        }
      };
      /** From here on no ask takes it, unless one has it by now. */
      const giveUp = async (): Promise<ReplyNote> => {
        for (;;) {
          const found = await look();
          if (found) return found;
          if (!record) continue;
          try {
            return (await ledger.note(record, noteId, { isTaken: false })) as ReplyNote;
          } catch (error) {
            if (!isFencedError(error)) throw error;
            record = undefined;
          }
        }
      };
      const { isTaken, issues } = (await lookFor(look, { goOn: false })) ?? (await giveUp());
      if (issues) throw new InvalidEventError(event.name, issues);
      return isTaken;
    },
  };
}
