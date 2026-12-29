import type { NetworkLogger } from '../logger.js';
import type { LogPlace } from './conversation-reads.js';
import type { ConversationTail, ConversationTails } from './conversation-tail.js';
import type { RunMeta } from './envelope.js';
import { PositionNotFoundError } from './run-errors.js';
import {
  type ChildStartedPayload,
  isRunEndEnvelope,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { RunningRun, RunRegistry } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/** Who follows a run that goes on in another process. */
export type RunFollower = {
  /** Also the events of the runs begun in it. */
  readonly children: boolean;
  /** Its events from the one with that id on. Default: all. */
  readonly since?: string | undefined;
  /** The ids of those the follower has. Each one it is given is added. */
  readonly seen: Set<string>;
  /** Gets each event once, in the order of the store. Without it none is read. */
  readonly onEvent?: (event: StoredEvent) => void;
  /** Told once how the run has ended, after all of its events. */
  readonly onEnd: (outcome: RunOutcome) => void;
  /** Told when the run goes on in this process now: there is more to hear of it there, and sooner. */
  readonly onHere?: (running: RunningRun) => void;
  /** Somebody else logs that the store does not answer. */
  readonly isQuiet?: boolean;
};

/** Looks for what is new, but only between `resume()` and `pause()`. */
export type Following = {
  readonly resume: () => void;
  readonly pause: () => void;
  /** Gives what the store has by now, and nothing after that. Tries it until the store answers. */
  readonly finish: () => Promise<void>;
  readonly stop: () => void;
};

export type FollowRunOptions = {
  readonly tails: ConversationTails;
  readonly registry: RunRegistry;
  readonly run: RunMeta & { readonly principalId?: string | undefined };
  readonly readRun: (run: RunMeta) => Promise<readonly StoredEvent[]>;
  /** Asks how the run ended; `undefined` while it goes on. */
  readonly findEnd: () => Promise<RunOutcome | undefined>;
  /** How often that is asked while no event says that it did. */
  readonly askEveryMs: number;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
  /** Whether the app is stopped: then it holds up nobody who wants to exit. */
  readonly isStopped: () => boolean;
};

/** How soon that is asked again when an event has said so. */
const ASK_AGAIN_MS = 500;

/** A conversation in which the run goes on, or one begun in it. */
type Log = {
  readonly tail: ConversationTail;
  /** Where it was read to; `undefined` before that is known. */
  place: { readonly at: LogPlace } | undefined;
  /** There is more to read. */
  isBehind: boolean;
  /** The runs in it whose events are given. */
  readonly runs: Set<string>;
};

type ChildEvent = StoredEvent & { readonly payload: ChildStartedPayload };

/**
 * Follows a run by what the store has of it. That is read once as a whole, then only what its
 * conversation got after that, together with all in this process who follow the same one.
 */
export function followRun(options: FollowRunOptions, follower: RunFollower): Following {
  const { tails, registry, run, readRun, findEnd, askEveryMs, logger, isStopped } = options;
  const { children, since, seen, onEvent, onEnd, onHere, isQuiet = false } = follower;
  const { runId, principalId } = run;
  /** By the id of the conversation. */
  const logs = new Map<string, Log>();
  /** The ids of its events before `since`. */
  const before = new Set<string | undefined>();
  /** The runs begun in it that are over: all there is of them was given. */
  const over = new Set<string>();
  /** It was read as a whole. */
  let isRead = false;
  /** When the event was read that ends it, in epoch milliseconds. */
  let endedAt: number | undefined;
  let isWanted = false;
  let isOver = false;
  /** For one that is to give what there is and no more: told when that is done, or it is stopped. */
  let onFinished: (() => void) | undefined;
  let working: Promise<void> | undefined;
  let hasFailed = false;
  let stopWatching = (): void => {};

  const logOf = (contextId: string): Log => {
    const known = logs.get(contextId);
    if (known) return known;
    const tail = tails.open(
      { contextId, principalId },
      {
        place: () => log.place,
        onLook: (asOf) => {
          if (asOf !== undefined) log.isBehind = true;
          work();
        },
        isStopped,
      },
    );
    const log: Log = { tail, place: undefined, isBehind: false, runs: new Set() };
    logs.set(contextId, log);
    if (isWanted) tail.resume();
    return log;
  };

  /** Those of `ids` need not be followed any more, nor the conversation when that was for them. */
  const leave = (contextId: string, ids: Iterable<string>): void => {
    const log = logs.get(contextId);
    for (const id of [...ids]) log?.runs.delete(id);
    if (!log || log.runs.size > 0) return;
    log.tail.stop();
    logs.delete(contextId);
  };

  /* ─── What the store has ─── */

  /** Whether it says that a run which is to be followed has begun in this one, or ended. */
  const isOfChild = (event: StoredEvent, name: string): event is ChildEvent =>
    children && event.name === name && (event.payload as ChildStartedPayload).detached !== true;

  /** The runs that have ended by one of `events`. Whoever reads them after that reads all of them. */
  const endedIn = (events: readonly StoredEvent[]): Set<string> =>
    new Set(
      events.flatMap((event) =>
        isOfChild(event, RunLifecycleEvent.childEnded) ? event.payload.runId : [],
      ),
    );

  const isAmong = (ids: ReadonlySet<string | undefined>, { meta }: StoredEvent): boolean =>
    meta.eventId !== undefined && ids.has(meta.eventId);
  const isSeen = (event: StoredEvent): boolean => isAmong(seen, event);

  /**
   * Gives those of `events` that are new, each run begun in one of them after the event that says it
   * began, and all of it before the one that says it ended.
   */
  const give = async (events: readonly StoredEvent[]): Promise<void> => {
    const ended = endedIn(events);
    for (const id of endedIn(events.filter(isSeen))) over.add(id);
    for (const event of events) {
      if (isOfChild(event, RunLifecycleEvent.childEnded)) await giveRest(event.payload);
      if (isOver) return;
      if (!isSeen(event)) {
        if (event.meta.eventId !== undefined) seen.add(event.meta.eventId);
        onEvent?.(event);
      }
      if (isOfChild(event, RunLifecycleEvent.childStarted)) await giveChild(event.payload, ended);
    }
  };

  /** One after the other: a run may have begun many, and the store has others to serve. */
  const giveChild = async (child: RunMeta, ended: ReadonlySet<string>): Promise<void> => {
    if (isOver || over.has(child.runId)) return;
    if (logs.get(child.contextId)?.runs.has(child.runId)) return;
    if (ended.has(child.runId) || onFinished) {
      await give(await readRun(child));
      over.add(child.runId);
      return;
    }
    const log = logOf(child.contextId);
    log.place ??= { at: await log.tail.end() };
    await give(await readRun(child));
    log.runs.add(child.runId);
  };

  /** Gives what is left of a run that was followed and is over. */
  const giveRest = async (child: RunMeta): Promise<void> => {
    if (!logs.get(child.contextId)?.runs.has(child.runId)) return;
    await give(await readRun(child));
    over.add(child.runId);
    leave(child.contextId, [child.runId]);
  };

  const giveAll = async (): Promise<void> => {
    if (!onEvent) return;
    const events = await readRun(run);
    const isStart = ({ meta }: StoredEvent): boolean => meta.eventId === since;
    const start = since === undefined ? 0 : Math.max(events.findIndex(isStart), 0);
    // They may have been added since it was noted from where on to read the conversation.
    for (const { meta } of events.slice(0, start)) before.add(meta.eventId);
    await give(events.slice(start));
  };

  /** Gives what was added to a conversation since it was read last. */
  const readOn = async (log: Log): Promise<void> => {
    while (log.place && log.isBehind && !isOver) {
      const { events, isAll, to, at } = await log.tail.read(log.place.at);
      const news = events.filter(
        (event) => log.runs.has(event.meta.runId) && !isAmong(before, event),
      );
      const isEnd = (event: StoredEvent) => event.meta.runId === runId && isRunEndEnvelope(event);
      if (news.some(isEnd)) endedAt = at;
      await give(news);
      log.place = { at: to };
      log.isBehind = !isAll;
    }
  };

  /* ─── Its follower ─── */

  /** Asks how the run ended, unless somebody has at `since` or later, in epoch milliseconds. */
  const askForEnd = (since: number): Promise<RunOutcome | undefined> =>
    logOf(run.contextId).tail.ask(`end of ${runId}`, since, findEnd);

  const begin = async (): Promise<void> => {
    const log = logOf(run.contextId);
    // From there on, whatever is added while it is read.
    log.place = { at: await log.tail.end() };
    if (isOver) return;
    log.runs.add(runId);
    // Before it is read: what it had when it ended is in that.
    const end = await askForEnd(Date.now());
    await giveAll();
    isRead = true;
    if (end) conclude(end);
  };

  const goOn = async (): Promise<void> => {
    if (onFinished) {
      await giveAll();
      return stop();
    }
    if (!isRead) return begin();
    for (const [contextId, log] of [...logs]) {
      try {
        await readOn(log);
      } catch (error) {
        if (!(error instanceof PositionNotFoundError)) throw error;
        // The conversation was deleted. When it is that of the run, it is looked at anew.
        if (contextId === run.contextId) isRead = false;
        else leave(contextId, log.runs);
      }
    }
    if (isOver) return;
    if (!isRead) return begin();
    const now = Date.now();
    const end = await askForEnd(
      endedAt === undefined ? now - askEveryMs : Math.max(endedAt, now - ASK_AGAIN_MS),
    );
    if (!end) return;
    if (endedAt === undefined) await giveAll();
    conclude(end);
  };

  const conclude = (end: RunOutcome): void => {
    if (isOver) return;
    stop();
    onEnd(end);
  };

  /** Goes on, unless it is doing so. When that fails, it is tried again with the next look. */
  const work = (): void => {
    if (working || isOver || !isWanted) return;
    working = goOn()
      .then(() => {
        hasFailed = false;
      })
      .catch((error) => {
        if (!hasFailed && !isOver && !isQuiet) {
          logger.error(`[m4trix] could not ask the store about run ${runId}, trying again:`, error);
        }
        hasFailed = true;
      })
      .finally(() => {
        working = undefined;
      });
  };

  const want = (): void => {
    isWanted = true;
    for (const { tail } of logs.values()) tail.resume();
    work();
  };

  const stop = (): void => {
    isOver = true;
    stopWatching();
    for (const { tail } of logs.values()) tail.stop();
    logs.clear();
    onFinished?.();
  };

  return {
    resume: () => {
      if (isWanted || isOver) return;
      want();
      stopWatching = registry.watch({ contextId: run.contextId, principalId }, (running) => {
        const { meta, run: here, place } = running;
        // Not one that this process has lost, or another start with its id, which will be refused.
        const isIt = meta.runId === runId && !here.outcome() && place?.hasBegun() !== false;
        if (isIt) onHere?.(running);
        return () => {};
      });
      // It may have been told at once.
      if (onFinished || isOver) stopWatching();
    },
    pause: () => {
      if (onFinished) return;
      isWanted = false;
      stopWatching();
      for (const { tail } of logs.values()) tail.pause();
    },
    finish: async () => {
      stopWatching();
      const finished = new Promise<void>((resolve) => {
        onFinished = resolve;
      });
      // Nobody has to look for what is new: only when the store fails, it is asked again.
      await working;
      if (isOver) return;
      for (const [contextId, { runs }] of [...logs]) leave(contextId, runs);
      logOf(run.contextId);
      want();
      await finished;
    },
    stop,
  };
}
