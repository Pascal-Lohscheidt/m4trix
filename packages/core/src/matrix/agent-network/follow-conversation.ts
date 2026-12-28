import { Effect, type Fiber } from 'effect';
import { type LogPosition, readOfRun, readOnFrom } from './conversation-reads.js';
import type { EventPlane } from './event-plane.js';
import { type FollowedEvent, type FollowedLog, followLog, nothingHeld } from './followed-log.js';
import { runStreams } from './plane-internals.js';
import { type ChildStartedPayload, isRunEndEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import type { Conversation, RunRegistry } from './run-registry.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';

/** What following a conversation needs to know. */
export type FollowInput<T> = {
  readonly registry: RunRegistry;
  readonly store: AgentNetworkStore;
  readonly conversation: Conversation;
  /** Where to begin. */
  readonly position: Promise<LogPosition>;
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
 */
export function followConversation<T>(input: FollowInput<T>): AsyncIterator<T, undefined> {
  const { registry, store, conversation, fromNow, view, plane } = input;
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
  let state: 'new' | 'going' | 'over' = 'new';
  /** The app has stopped: nothing more will be told. */
  let isLast = false;
  let isAnswering = false;
  let leaveApp = (): void => {};
  let leaveConversation = (): void => {};

  /* ─── The logs ─── */

  const open = (
    where: Conversation,
    run: Followed | undefined,
    how: { readonly isAnnounced: boolean; readonly fromNow: boolean },
  ): Branch => {
    const runId = run?.runId;
    const inStore = { store, conversation: where, signal: reading.signal };
    const log = followLog({
      readOn: runId === undefined ? readOnFrom(inStore, input.position) : readOfRun(inStore, runId),
      isOfOneRun: runId !== undefined,
      // The position of the conversation itself says it already.
      fromNow: runId !== undefined && how.fromNow,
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
      close: () => {
        if (branch.isClosed) return;
        branch.isClosed = true;
        if (runId !== undefined) branches.delete(runId);
        stopWatching();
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
      // A child run ends with the one it was begun in, reader or not.
      const closeStream = isChild ? undefined : runStreams(running.plane).open(meta.runId);
      return () => {
        stopHearing();
        closeStream?.();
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
  /** The events of any other child run are in the log of the conversation. */
  const isElsewhere = ({ contextId }: { readonly contextId: string }): boolean =>
    contextId !== conversation.contextId;

  const childOf = ({ stored, told }: FollowedEvent): ChildStartedPayload =>
    (stored ?? told.envelope).payload as ChildStartedPayload;

  /** Where the child runs are that an event of `branch` is about. */
  const childrenOf = (branch: Branch, { detached }: ChildStartedPayload): Map<string, Branch> =>
    (detached && main ? main : branch).children;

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

  const isOver = ({ runId, hasEnded }: Branch): boolean =>
    hasEnded || registry.find(runId as string, principalId) === undefined;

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

  const take = ({ branch, event }: Head): void => {
    branch.log.take();
    branch.hasBegun = true;
    const { name, meta } = event;
    if (name === RunLifecycleEvent.childStarted) announce(branch, event);
    if (name === RunLifecycleEvent.childEnded) {
      const child = childOf(event);
      childrenOf(branch, child).delete(child.runId);
      given.delete(child.runId);
    }
    if (!isRunEndEnvelope(event)) return;
    if (meta.runId === branch.runId) branch.hasEnded = true;
    for (const child of branch.children.values()) {
      if (child.parentRunId === meta.runId) child.isLeft = true;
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
    if (isLast) leaveUnread();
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
      const { open: openStream, finished } = runStreams(plane);
      let close: (() => void) | undefined = openStream();
      let stopWaiting: Fiber.Fiber<void> | undefined;
      leaveApp = () => {
        close?.();
        close = undefined;
        stopWaiting?.interruptUnsafe();
      };
      stopWaiting = Effect.runFork(
        Effect.map(finished, () => {
          isLast = true;
          answer();
        }),
      );
    }
    open(conversation, undefined, { isAnnounced: true, fromNow });
  };

  const end = (): void => {
    state = 'over';
    reading.abort();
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
