import { Effect, type Fiber } from 'effect';
import type { PositionWithChildren } from './children-elsewhere.js';
import { type LogPosition, type LogReader, readOfRun, readOnFrom } from './conversation-reads.js';
import type { ConversationTail, ConversationTails } from './conversation-tail.js';
import type { RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import type { Following } from './follow-run.js';
import { type FollowedEvent, type FollowedLog, followLog, nothingHeld } from './followed-log.js';
import { runStreams } from './plane-internals.js';
import type { ReadersElsewhere } from './readers-elsewhere.js';
import { type ChildStartedPayload, isRunEndEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import { type Conversation, hasBegunHere, type RunRegistry } from './run-registry.js';
import type { RunElsewhere } from './runs-elsewhere.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';

/** What following a conversation needs to know. */
export type FollowInput<T> = {
  readonly registry: RunRegistry;
  readonly store: AgentNetworkStore;
  /** For a store that other processes write to: what tells of their events. */
  readonly tails: ConversationTails | undefined;
  /** What tells the others that somebody reads their runs. */
  readonly readers: ReadersElsewhere | undefined;
  /** A run that is not in this process. */
  readonly elsewhere: (run: RunMeta & Conversation) => RunElsewhere;
  readonly conversation: Conversation;
  /** Where to begin. */
  readonly position: Promise<PositionWithChildren>;
  /** That is where the conversation was when it was asked for, not an event somebody has seen. */
  readonly fromNow: boolean;
  /** Also the events of child runs in conversations of their own. */
  readonly children: boolean;
  /**
   * What the reader gets of an event, `undefined` for nothing. `isInConversation`: the event is in the
   * log of the conversation itself, so it is a position in it.
   */
  readonly view: (event: FollowedEvent, isInConversation: boolean) => T | undefined;
  /** The plane of an app: it ends with that, which waits for it as long as it is read. */
  readonly plane: EventPlane | undefined;
};

/** The conversation, or a child run in a conversation of its own, with the runs begun in it. */
type Branch = {
  /** The child run; `undefined` for the conversation. */
  readonly runId: string | undefined;
  /** The run it was begun in. */
  readonly parentRunId: string | undefined;
  /** It goes on when that is over, so it is one of the conversation, whatever it was begun in. */
  readonly isDetached: boolean;
  readonly log: FollowedLog;
  /** Those over stay in it until the log has said so too: they must not be read again. */
  readonly children: Map<string, Branch>;
  /**
   * Its reader got the event that says the run began. Until then nothing of the run comes: that event
   * may be the next, unless it was before the position.
   */
  isAnnounced: boolean;
  /** It went on when the reader came, from then on: the store does not say where that was. */
  readonly isKept: boolean;
  /** Some event of it was given. */
  hasBegun: boolean;
  /** Its run-end event was given. */
  hasEnded: boolean;
  /** It is over, and everything in it was given. */
  isClosed: boolean;
  /**
   * The run it was begun in has ended: nothing in that says any more that this one did. Of a detached
   * run maybe nothing ever does.
   */
  isLeft: boolean;
  /** All of it is in the store: when that was read, it is over. */
  isFinal: boolean;
  /** Looks for events of other processes while somebody waits for one. */
  readonly tail: Pick<ConversationTail, 'resume' | 'pause'> | undefined;
  readonly close: () => void;
};
type Head = { readonly branch: Branch; readonly event: FollowedEvent };

/** What a child run is followed as. */
type Followed = Pick<Branch, 'isDetached'> & {
  readonly runId: string;
  readonly parentRunId: string;
};

/**
 * Follows a conversation across its runs, from the first `next()` until `return()`: every durable
 * event after the position once, in the order of the store, and the transient ones that come
 * meanwhile. While it does, the runs in the conversation have a reader (see `reconnectWindow`).
 *
 * Nothing is read ahead, and nobody waits for who does not read: events that were told are held up to
 * a number, and what is more is read from the store when it is asked for. The events of a child run
 * come after the one that says it began, and before the one that says it ended. Those going on at the
 * position come from their beginning, as nothing says how much of them was seen; from now on, with
 * their next event.
 *
 * With `tails` it is the same for the runs of other processes, but for their transient events, which
 * stay there, and all else may come a second later. A child run that went on there at the position,
 * and is not among those of that, comes as a whole when it is over.
 */
export function followConversation<T>(input: FollowInput<T>): AsyncIterator<T, undefined> {
  const { registry, store, tails, readers, conversation, fromNow, view, plane } = input;
  const { principalId } = conversation;
  type Call = {
    readonly resolve: (result: IteratorResult<T, undefined>) => void;
    readonly reject: (error: unknown) => void;
  };
  /** Calls of `next()` that have no answer yet. */
  const calls: Call[] = [];
  const held = nothingHeld();
  const reading = new AbortController();
  let main: Branch | undefined;
  /** Those of the child runs that are followed, whatever they were begun in. */
  const branches = new Map<string, Branch>();
  /** The detached runs that were read to their end before anything was told of that. */
  const given = new Set<string>();
  /** Those runs of other processes that its reader knows of, and that count it. */
  const readThere = new Map<string, { readonly leave: () => void; readonly end: Following }>();
  let state: 'new' | 'going' | 'over' = 'new';
  /** The app has stopped: nothing more will be told. */
  let isLast = false;
  let isAnswering = false;
  let leaveApp = (): void => {};
  /**
   * The app hands the run `runId` of the conversation over: the reader is over as soon as others can
   * have that. What it streams from then on can only be read there.
   */
  let endWith = (_runId: string): void => {};
  let leaveConversation = (): void => {};

  /* ─── The logs ─── */

  const open = (
    where: Conversation,
    run: Followed | undefined,
    how: {
      readonly isAnnounced: boolean;
      readonly fromNow: boolean;
      /** The event since which that is, if it is known. */
      readonly last?: string | undefined;
    },
  ): Branch => {
    const runId = run?.runId;
    const inStore = { store, conversation: where, signal: reading.signal };
    const isHere = (): boolean => registry.find(runId as string, principalId) !== undefined;
    const tail: ConversationTail | undefined = tails?.open(where, {
      place: () => reader.place(),
      onLook: (asOf) => {
        if (asOf === undefined) return;
        log.reread(asOf);
        answer();
      },
      isStopped: () => isLast,
    });
    const reader: LogReader =
      runId === undefined
        ? readOnFrom(inStore, findChildrenAt(input.position), tail)
        : readOfRun(inStore, runId, tail && { shared: tail, isHere });
    const log = followLog({
      readOn: reader.readOn,
      isOfOneRun: runId !== undefined,
      // The position of the conversation itself says it already.
      fromNow: runId !== undefined && how.fromNow && how.last === undefined,
      after: how.last,
      held,
      onTold: ({ name, meta, payload }) => {
        // Heard from its beginning, however late the reader gets to know of it.
        if (name === RunLifecycleEvent.childStarted) expectChild(branch, meta.runId, payload);
      },
      onChange: () => answer(),
      onFailure: fail,
    });
    const children = new Map<string, Branch>();
    const branch: Branch = {
      runId,
      parentRunId: run?.parentRunId,
      isDetached: run?.isDetached ?? false,
      log,
      children,
      isAnnounced: how.isAnnounced,
      isKept: how.fromNow,
      hasBegun: false,
      hasEnded: false,
      isClosed: false,
      isLeft: run?.isDetached ?? false,
      isFinal: false,
      tail,
      close: () => {
        if (branch.isClosed) return;
        branch.isClosed = true;
        if (runId !== undefined) branches.delete(runId);
        stopWatching();
        tail?.stop();
        log.close();
        for (const child of children.values()) child.close();
      },
    };
    if (runId === undefined) main = branch;
    else branches.set(runId, branch);
    const stopWatching = registry.watch(where, (running) => {
      const { meta, isChild } = running;
      if (runId !== undefined && meta.runId !== runId) return () => {};
      const stopHearing = log.hear(running);
      // It went on in another process: what that has stored comes first.
      if (runId !== undefined && reader.place()) log.reread();
      // A child run ends with the one it was begun in, reader or not.
      const closeStream = isChild ? undefined : runStreams(running.plane).open(meta.runId);
      return () => {
        stopHearing();
        closeStream?.();
        // Unless it goes on in another process.
        if (running.run.elsewhere()) log.reread();
        else branch.isFinal = true;
        if (runId === undefined && running.run.isHandedOver()) endWith(meta.runId);
        // It may be a child run whose end nobody told.
        answer();
      };
    });
    // Those of a run that is read from its beginning are in what is read.
    if (input.children && (runId === undefined || how.fromNow)) {
      for (const { meta, parent, detachedFrom } of registry.begunIn({ ...where, runId })) {
        const from = parent ?? detachedFrom;
        if (!from || !isElsewhere(meta)) continue;
        const child = { runId: meta.runId, parentRunId: from.runId, isDetached: !parent };
        const ofChild = { contextId: meta.contextId, principalId };
        children.set(meta.runId, open(ofChild, child, { ...how, isAnnounced: false }));
      }
    }
    return branch;
  };
  /** Follows the child runs, too, that go on in other processes at the position. */
  const findChildrenAt = async (position: FollowInput<T>['position']): Promise<LogPosition> => {
    const found = await position;
    if (found.after?.runId !== undefined && state === 'going') readIt(found.after.runId);
    for (const { run, parentRunId, isDetached, last } of found.children ?? []) {
      const { runId, contextId } = run;
      const parent = branches.get(parentRunId) ?? main;
      if (!parent || !isElsewhere(run) || branches.has(runId)) continue;
      const how = { isAnnounced: false, fromNow, last };
      const child = open({ contextId, principalId }, { runId, parentRunId, isDetached }, how);
      childrenIn(parent, isDetached).set(runId, child);
    }
    return found;
  };
  /** The events of any other child run are in the log of the conversation. */
  const isElsewhere = ({ contextId }: { readonly contextId: string }): boolean =>
    contextId !== conversation.contextId;

  const childOf = ({ stored, told }: FollowedEvent): ChildStartedPayload =>
    (stored ?? told.envelope).payload as ChildStartedPayload;

  /** Where the child runs are that an event of `branch` is about. */
  const childrenOf = (branch: Branch, { detached }: ChildStartedPayload): Map<string, Branch> =>
    childrenIn(branch, detached === true);
  const childrenIn = (branch: Branch, isDetached: boolean): Map<string, Branch> =>
    (isDetached && main ? main : branch).children;

  /** The child run that an event of the run `parentRunId` in `branch` is about, followed as of now. */
  const expectChild = (
    branch: Branch,
    parentRunId: string,
    payload: unknown,
  ): Branch | undefined => {
    const about = payload as ChildStartedPayload;
    const { runId, contextId, detached: isDetached = false } = about;
    if (!input.children || !isElsewhere({ contextId }) || given.has(runId)) return undefined;
    const children = childrenOf(branch, about);
    const known = children.get(runId);
    if (known) return known;
    // Of those over that nobody asked for yet, the store has as much. There may be many.
    for (const [id, child] of children) {
      const { isAnnounced, isKept, hasBegun, log } = child;
      if (isAnnounced || isKept || hasBegun || !log.holdsNothing() || !isOver(child)) continue;
      child.close();
      children.delete(id);
    }
    const how = { isAnnounced: false, fromNow: false };
    const child = open({ contextId, principalId }, { runId, parentRunId, isDetached }, how);
    children.set(runId, child);
    return child;
  };

  /** The child run that `event` of `branch` says something about: its reader knows of it now. */
  const announce = (branch: Branch, event: FollowedEvent): Branch | undefined => {
    const child = childOf(event);
    const isEnd = event.name === RunLifecycleEvent.childEnded;
    // From now on: it began before that, and was over.
    if (isEnd && fromNow && !childrenOf(branch, child).has(child.runId)) return undefined;
    const announced = expectChild(branch, event.meta.runId, child);
    if (!announced) return undefined;
    announced.isAnnounced = true;
    // Its beginning is after the position, so all of it is.
    if (!isEnd) announced.log.fromBeginning();
    return announced;
  };

  const isOver = ({ runId, hasEnded, isFinal, tail }: Branch): boolean =>
    hasEnded || ((isFinal || !tail) && registry.find(runId as string, principalId) === undefined);

  /** The run it was begun in says that it is over, so the store has all of it by now. */
  const finish = (child: Branch): void => {
    if (child.isFinal || !child.tail) return;
    child.isFinal = true;
    child.log.reread();
  };

  /** Whether what is still to come may say that `child` began. */
  const isUnsure = ({ isAnnounced, parentRunId }: Branch): boolean => {
    if (isAnnounced) return false;
    const from = branches.get(parentRunId as string) ?? main;
    return from !== undefined && (from.log.peek() !== undefined || !from.log.isDrained());
  };

  /**
   * The next event of `branch` and those in it, in the order they were told in; `undefined` when
   * there is none, `'waits'` when something has to be read first.
   */
  const headOf = (branch: Branch): Head | 'waits' | undefined => {
    const own = branch.log.peek();
    if (!own && !branch.log.isDrained()) return 'waits';
    const isEnd = own?.name === RunLifecycleEvent.childEnded;
    /** The run whose end is next: all of it comes first. */
    const ending = own && isEnd ? announce(branch, own) : undefined;
    if (ending) finish(ending);
    let first: Head | undefined = own && { branch, event: own };
    for (const [runId, child] of branch.children) {
      if (child.isClosed && child.isLeft) branch.children.delete(runId);
      if (child.isClosed || isUnsure(child)) continue;
      const head = headOf(child);
      if (head === 'waits') return head;
      if (!head && isOver(child)) {
        child.close();
        if (child.isDetached) given.add(runId);
        continue;
      }
      if (child === ending) return head ?? 'waits';
      if (head && (!first || head.event.number <= first.event.number)) first = head;
    }
    return first;
  };

  /* ─── Its reader ─── */

  /** Has the process of the run know that somebody reads it, and looks whether there still is one. */
  const readIt = (runId: string): void => {
    const running = registry.find(runId, principalId);
    if (!readers || readThere.has(runId) || (running && hasBegunHere(running))) return;
    const run = { ...conversation, runId };
    // What it says, and its end, are in the conversation. But who asks for a run whose process is gone
    // has it ended, and else nobody may.
    const end = input.elsewhere(run).follow({
      children: false,
      seen: new Set(),
      onEnd: () => {},
      isQuiet: true,
    });
    end.resume();
    readThere.set(runId, { leave: readers.open(run), end });
  };
  const readNoMore = (runId: string): void => {
    const run = readThere.get(runId);
    run?.leave();
    run?.end.stop();
    readThere.delete(runId);
  };

  const take = ({ branch, event }: Head): void => {
    branch.log.take();
    branch.hasBegun = true;
    const { name, meta } = event;
    // Those begun in others end with them.
    if (branch === main && meta.parentRunId === undefined) {
      if (isRunEndEnvelope(event)) readNoMore(meta.runId);
      else readIt(meta.runId);
    }
    if (name === RunLifecycleEvent.childStarted) announce(branch, event);
    if (name === RunLifecycleEvent.childEnded) {
      const child = childOf(event);
      childrenOf(branch, child).delete(child.runId);
      given.delete(child.runId);
    }
    if (!isRunEndEnvelope(event)) return;
    if (meta.runId === branch.runId) branch.hasEnded = true;
    for (const child of branch.children.values()) {
      if (child.parentRunId !== meta.runId) continue;
      child.isLeft = true;
      if (!child.isDetached) finish(child);
    }
  };

  const answer = (): void => {
    if (isAnswering || state !== 'going' || !main) return;
    isAnswering = true;
    try {
      while (calls.length > 0) {
        const head = headOf(main);
        if (!head && isLast) end();
        if (!head || head === 'waits') break;
        take(head);
        const value = view(head.event, head.branch === main);
        if (value !== undefined) calls.shift()?.resolve({ done: false, value });
      }
    } catch (error) {
      // Such as what a schema throws. It is the reader's: whoever told of an event is not to have it.
      fail(error);
    } finally {
      isAnswering = false;
    }
    lookFurther();
    if (isLast) leaveUnread();
  };

  /** Has it looked for what other processes add, but only while somebody waits for that. */
  const lookFurther = (): void => {
    if (!tails) return;
    const isWaiting = state === 'going' && calls.length > 0;
    const looking = [
      ...[main, ...branches.values()].map((branch) => branch?.tail),
      ...[...readThere.values()].map(({ end }) => end),
    ];
    for (const it of looking) {
      if (isWaiting) it?.resume();
      else it?.pause();
    }
  };

  /** Ends the wait of a stopping app for a reader that has left. One that reads asks again at once. */
  const leaveUnread = (): void => {
    if (calls.length > 0) return;
    setTimeout(() => {
      if (calls.length === 0) leaveApp();
    }, 0);
  };

  const begin = (): void => {
    state = 'going';
    leaveConversation = registry.readers.open(conversation);
    if (plane) {
      const { open: openStream, finished, left } = runStreams(plane);
      let close: (() => void) | undefined = openStream();
      let stopWaiting: Fiber.Fiber<void> | undefined;
      leaveApp = () => {
        close?.();
        close = undefined;
        stopWaiting?.interruptUnsafe();
      };
      const wait = (over: Effect.Effect<void>): void => {
        stopWaiting?.interruptUnsafe();
        stopWaiting = Effect.runFork(
          Effect.map(over, () => {
            isLast = true;
            answer();
          }),
        );
      };
      wait(finished);
      endWith = (runId) => {
        if (close) wait(left(runId));
      };
    }
    open(conversation, undefined, { isAnnounced: true, fromNow });
  };

  const end = (): void => {
    state = 'over';
    reading.abort();
    for (const runId of [...readThere.keys()]) readNoMore(runId);
    main?.close();
    leaveConversation();
    leaveApp();
    for (const { resolve } of calls.splice(0)) resolve({ done: true, value: undefined });
  };

  function fail(error: unknown): void {
    if (state === 'over') return;
    // Whatever can fail is only done for a call that waits.
    calls.shift()?.reject(error);
    end();
  }

  return {
    next: () =>
      new Promise((resolve, reject) => {
        if (state === 'over') return resolve({ done: true, value: undefined });
        calls.push({ resolve, reject });
        if (state === 'new') begin();
        answer();
      }),
    return: async () => {
      if (state !== 'over') end();
      return { done: true, value: undefined };
    },
  };
}
