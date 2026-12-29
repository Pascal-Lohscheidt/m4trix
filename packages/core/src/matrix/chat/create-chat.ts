import { isChildContext } from '../agent-network/child-context.js';
import { isSameJson } from '../agent-network/same-json.js';
import type { AcceptedRun } from '../io/types.js';
import { applyChatEvent, type ChatEventLike, isWaiting } from './apply-chat-event.js';
import { ChatError } from './chat-error.js';
import { readFiles } from './chat-files.js';
import type { ChatMessage } from './chat-message.js';
import {
  ANSWER_LIMIT,
  type ChatRequestOptions,
  isWorthATry,
  newId,
  parseJson,
  patience,
  request,
  TRIES,
  textOf,
} from './chat-request.js';
import { CHAT_RUNS, ChatEventName, RUN_QUEUED, RunEndName } from './event-names.js';
import { type FollowedEvent, follow, isBeforeRun, isCutOff, isTheEnd } from './follow-run.js';
import {
  approvalDecided,
  type ChatFile,
  type ChatRuns,
  type ChatStartEvent,
  isRunEnd,
  type RunEndEvent,
  userMessage,
} from './page-events.js';
import {
  awaits,
  callsIn,
  decidedBy,
  hasArrived,
  isIn,
  isKept,
  isOpen,
  isPosted,
  isShown,
  type Sending,
  shownAs,
} from './sending.js';
import type { StoredChat } from './stored-chat.js';

// This file goes into browser bundles.

/**
 * - `loading`: the messages are not there yet, or not all of them.
 * - `ready`: the user may write.
 * - `running`: something was sent, or a run is going on. `stop()` ends it. The user may write all the
 *   same: `whenBusy` of the endpoint says what becomes of a message then.
 * - `awaiting-approval`: it goes on once the calls in the state of this name are decided. The user
 *   may also write something else instead.
 * - `failed`: `error` says what went wrong. The user may write; `reload()` asks the server again. A
 *   page that is loaded later finds a failed run in its message (`ChatAssistantMessage.status`).
 *
 * After `close()` nothing is running or loading for the page, whatever goes on at the server.
 */
export type ChatStatus = 'loading' | 'ready' | 'running' | 'awaiting-approval' | 'failed';

/** What a page shows. A new object after each change, and the same one until then. */
export type ChatSnapshot = {
  /**
   * With what was just sent, and the text that is being written. A message that waits for the end of
   * a run stands at the end, with `isWaiting`.
   */
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly status: ChatStatus;
  /**
   * What went wrong with the chat, or with what was sent or stopped last. It goes when something is
   * sent, stopped or loaded. With the status `running` it is about a `stop()`, a decision or a
   * message that did not work, while another run goes on.
   */
  readonly error?: ChatError;
};

export type CreateChatOptions = ChatRequestOptions & {
  /** Where the server has its `chatEndpoint`, with the id of the chat: `/api/chat?chat=42`. */
  readonly url: string;
  /**
   * Shows at once what this page has not begun: what the user does in another tab or on another
   * device, a run that your server begins, what comes of a task in the background. Default `false`:
   * the page looks for that when the user comes back to it.
   *
   * It costs one connection to the server for as long as the page is open. The page lets go of it
   * while it is hidden and nothing goes on. Serve such pages with HTTP/2: with HTTP/1.1, a browser
   * has only six connections to a host, for all tabs together.
   */
  readonly follow?: boolean;
};

/** A chat on a page (`createChat`). Its functions need no `this`: hand them over as they are. */
export type Chat = {
  /** The chat as it is now. The same object until something changes, as `useSyncExternalStore` needs. */
  readonly getSnapshot: () => ChatSnapshot;
  /**
   * Calls `listener` after each change, until you call what it returns. The first one opens the
   * chat, and when the last one is gone it is closed.
   */
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Sends a message of the user and follows the run it starts. The message is in `messages` at
   * once, its files as soon as they are read. The promise resolves when the server has it.
   *
   * It may be called while a run goes on. Then the message has `isWaiting` until it is its turn, or
   * the agent reads it: that is up to the `whenBusy` of the endpoint. Several are sent one after the
   * other.
   *
   * It rejects with a `ChatError` when the message was not taken, and is no longer in `messages`
   * then: put the text back where the user can send it again.
   *
   * - `busy`: a run is going on, and the endpoint has `whenBusy: 'reject'`. Or the message could not
   *   be sent for two minutes, because of what is before it.
   * - `stopped`: `stop()` came before the server had it.
   * - `disconnected`: the server could not be reached for a minute; a large message has more time.
   *   It may have arrived all the same: `reload()` shows it then.
   * - `refused`: the server does not want it, or a file could not be read. With a `status` of 500 or
   *   more the server has failed, and may have it all the same.
   *
   * The snapshot has the last two as its `error`.
   *
   * A message that waits may lose the server that has it. Then the page sends it to the next one. If
   * that does not take it, e.g. because the login has expired, the message stays with `isWaiting`, and
   * the status is `failed`. It is sent again when the user comes back to the page or sends something
   * else, and by `reload()`. `stop()` takes it back.
   */
  readonly send: (
    text: string,
    options?: {
      /** What an `<input type="file">` has as its `files`, or files you have read already. */
      readonly files?: ArrayLike<Blob | ChatFile> | null;
    },
  ) => Promise<void>;
  /**
   * Answers a tool call that awaits an approval; of several calls, each on its own and in any order.
   * The `reason` of a no goes to the model. Does nothing for a call that awaits none (any more).
   * When somebody else was first, their decision counts, and the page shows that one instead.
   * The promise is that of `send`, but it is sent only when no run is going on.
   */
  readonly decide: (toolCallId: string, approved: boolean, reason?: string) => Promise<void>;
  /**
   * Stops what is going on, and takes back what the user has sent since: a message that waits is not
   * answered, and one that has not arrived yet is not sent any more. What another page has sent stays.
   *
   * Resolves once the server has stopped the run, or it was over. Rejects with the `ChatError` that
   * the snapshot has as well when that did not work, e.g. because the server cannot be reached for a
   * minute: the run may go on then. Leaving the page right after it is fine.
   *
   * What works in the background goes on (`ChatToolPart.background`). With the `toolCallId` of such a
   * call, it stops that task and nothing else. Does nothing when none is at work (any more).
   */
  readonly stop: {
    (): Promise<void>;
    (task: { readonly toolCallId: string }): Promise<void>;
  };
  /** Loads the chat again, e.g. after it `failed`. Does nothing while a run is going on. */
  readonly reload: () => void;
  /**
   * Stops following the chat, not its run: that goes on for the `reconnectWindow` of the server.
   * What was sent is still brought to the server, but not again and again. Subscribing, sending or
   * `reload()` opens the chat again.
   */
  readonly close: () => void;
};

/** How long a message waits for a look at the server: it may say that a run is going on. */
const LOOK_LIMIT = 1_000;

/** How long it waits for its turn, whatever is in its way. */
const TURN_LIMIT = 120_000;

/** After how long a page that follows the chat asks again a server that it could not reach. */
const PAUSE = 30_000;

/** After how long it asks about a message that the server has, and of which it hears nothing. */
const UNHEARD = 10_000;

/** The same when it was stopped, or when the line has just come to another server. */
const SOON = 1_000;

/** And when a run before it is over: longer than the server that has it takes to begin it. */
const NEXT = 3_000;

/**
 * A chat with a `chatEndpoint` as a small store, for any framework or none:
 *
 * ```ts
 * const chat = createChat({ url: '/api/chat?chat=42' });
 * // React
 * const { messages, status, error } = useSyncExternalStore(
 *   chat.subscribe, chat.getSnapshot, chat.getSnapshot,
 * );
 * ```
 *
 * It is about one chat for good: for another `url`, make another one.
 *
 * Nothing is sent before the first `subscribe` or `send`, so it may be made while rendering, on the
 * server too. Then it loads the messages and follows the runs that go on or wait: a reload in the
 * middle of an answer goes on where the page was. A lost connection is taken up again, and what was
 * lost on the way to the server is sent again, never twice. It tries for up to a minute, then the
 * status is `failed`. When the user comes back to the page it looks for what has happened elsewhere,
 * e.g. in another tab. With `follow` it shows that at once.
 */
export function createChat({ url, follow: isFollowing, ...options }: CreateChatOptions): Chat {
  /*
   * What the page shows is made of two things: `messages`, which are the server's and change with
   * what it says, and on top of them `sendings`, what the user did that has no place among them yet.
   *
   * The page reads one thing at a time (`work`): how the chat stands, and then its line for as long as
   * something goes on (`load`), or the run that comes of a sending (`answer`). Beside that it sends
   * what the user does meanwhile (`post`), and stops runs. A page that follows the chat always has
   * its line, so it sends everything beside that.
   */
  let messages: ReadonlyArray<ChatMessage> = [];
  let sendings: ReadonlyArray<Sending> = [];
  /** How the chat stood when it was loaded last: to ask whether it still does. */
  let loaded: Loaded | undefined;
  /**
   * The runs that go on (`true`) or wait, as far as the page is told. Those that wait have the id of
   * their event here, if it is known: another run may take it.
   */
  const going = new Map<string, true | string>();
  /** The runs that have ended for this page: it does not follow one again by itself. */
  const over = new Set<string>();
  /** That no server had a run any more. With it, how far the page has got in that. */
  let lost: FollowedEvent | undefined;
  /** The runs that the user has stopped, with how that goes. */
  const stops = new Map<string, Promise<unknown>>();
  /** That the tasks are over which the user has stopped: the chat only says so once its agent does. */
  let stoppedTasks: ReadonlyArray<ChatEventLike> = [];

  let error: ChatError | undefined;
  /** The error is that the page does not know how the chat stands: it goes when it does again. */
  let isBehind = false;

  /** There as long as the chat is open. Aborted when it is closed. */
  let session: AbortController | undefined;
  let isWorking = false;
  let isPosting = false;
  /** The chat has to be loaded, and the page says so. */
  let isLoading = true;
  /** The same, but nobody is told. */
  let isLooking = false;
  /** The request for the chat that has no answer yet, and whether it may be cut short. */
  let asking: { readonly line: AbortController; readonly isQuiet: boolean } | undefined;
  /** What the page reads: the line of the chat, or that of a run it has begun. Aborted to hang up. */
  let reading: { readonly line: AbortController; readonly isOfChat: boolean } | undefined;
  /** Reading on is of no use: the chat has to be loaded again. */
  let isStale = false;
  /** The runs that the server knew nothing of when the page came to it last. */
  let doubts = '';
  /** For when the page asks about what waits, of which it may never hear (see `checkIn`). */
  let check: ReturnType<typeof setTimeout> | undefined;
  /** For when a page that follows the chat, and has no line, asks again. */
  let pause: ReturnType<typeof setTimeout> | undefined;
  /** Aborted, and replaced, when something happens that somebody may wait for. */
  let bell = new AbortController();

  const listeners = new Set<() => void>();
  let snapshot: ChatSnapshot = { messages, status: 'loading' };
  /** What the messages of the snapshot were made of. */
  let shownFrom = [messages, sendings, stoppedTasks] as const;

  const ring = (): void => {
    bell.abort();
    bell = new AbortController();
  };

  /** Whether the user sent something of which nobody knows yet what comes of it. */
  const isSending = (): boolean =>
    sendings.some((sending) => sending.state !== 'arrived' && !isKept(sending));

  const isRunning = (): boolean =>
    isSending() || going.size > 0 || (sendings.some(isOpen) && !error);

  /** What is wrong with the chat, or else with what no server takes. */
  const problem = (): ChatError | undefined => error ?? sendings.find(isKept)?.lost;

  /** Whether something goes on or waits that the user has not stopped. */
  const isBusy = (): boolean => [...going.keys()].some((runId) => !stops.has(runId));

  const statusWith = (shown: ReadonlyArray<ChatMessage>): ChatStatus => {
    if (session && isRunning()) return 'running';
    if (isLoading) return 'loading';
    if (problem()) return 'failed';
    return turnOf(shown) === 'awaiting-approval' ? 'awaiting-approval' : 'ready';
  };

  const update = (): void => {
    const { messages: before } = snapshot;
    const [, sendingsBefore] = shownFrom;
    let shown = before;
    const from = [messages, sendings, stoppedTasks] as const;
    if (from.some((it, index) => it !== shownFrom[index])) {
      const own = sendings.filter((sending) => !isShown(messages, sending)).map(shownAs);
      shown = [...own, ...stoppedTasks].reduce(applyChatEvent, messages);
      // With something of the user on top, not all that happens below it can be seen.
      if ((sendingsBefore[0] ?? sendings[0]) && isSameJson(shown, before)) shown = before;
      shownFrom = from;
    }
    const status = statusWith(shown);
    const reason = problem();
    if (shown === before && status === snapshot.status && reason === snapshot.error) return;
    snapshot = { messages: shown, status, ...(reason && { error: reason }) };
    for (const listener of [...listeners]) listener();
  };

  /** Nobody asks any more whether the chat has what has arrived, or may have (`lost`). */
  const giveUp = (): void => {
    for (const sending of sendings) {
      if (sending.state !== 'arrived') continue;
      if (sending.lost) giveBack(sending, sending.lost);
      else sending.resolve();
    }
  };

  /** The page does not know how the chat goes on. */
  const loseSight = (reason: ChatError): void => {
    giveUp();
    isLoading = false;
    // It says nothing about a message that is on its way.
    if (!isSending()) error = reason;
    isBehind = true;
  };

  const settle = (sending: Sending): void => {
    clearTimeout(sending.timer);
    sending.state = 'settled';
    sendings = sendings.filter((other) => other !== sending);
  };

  /** The user has it back. But one that a server had once stays: nobody has its text any more. */
  const giveBack = (sending: Sending, reason: ChatError): void => {
    if (sending.state === 'settled') return;
    const { kind } = reason;
    const isOver = kind === 'stopped' || kind === 'failed' || stops.has(sending.runId);
    if (sending.isAccepted && !isOver) {
      clearTimeout(sending.timer);
      sending.state = 'kept';
      sending.lost = reason;
      sending.isBehind = true;
      sendings = [...sendings];
      // One that follows the chat goes on without the user, as in `work`: here while its line is open.
      if (isFollowing && isWorthATry(reason)) {
        sending.timer = setTimeout(() => {
          if (!reading) return;
          sendAgain();
          goOn();
        }, PAUSE);
      }
      return;
    }
    settle(sending);
    sending.reject(reason);
    // Nothing is wrong with the chat, and the user knows of the other run, or has pressed stop.
    if (kind === 'busy' || kind === 'stopped') return;
    error = reason;
    // The server has said no to this: that is so also when the page knows again how the chat stands.
    if (kind === 'refused') isBehind = false;
  };

  /** It may be sent, once nothing is before it. */
  const isReady = (sending: Sending): void => {
    clearTimeout(sending.timer);
    sending.state = 'waiting';
    // It may have been sent before, to a server that is gone.
    sending.line = new AbortController();
    sending.stopped = undefined;
    sending.checkAt = undefined;
    // Then nobody waits for its promise any more.
    if (sending.isAccepted) return;
    sending.timer = setTimeout(() => {
      giveBack(sending, BUSY());
      update();
      goOn();
    }, TURN_LIMIT);
  };

  /** It may be sent once more, as if it never had been. */
  const isNew = (sending: Sending): void => {
    sending.lost = undefined;
    sending.patient = undefined;
    isReady(sending);
  };

  /** What no server took may be sent once more. */
  const sendAgain = (): void => sendings.filter(isKept).forEach(isNew);

  /** Something goes on that may be before it, and nobody has stopped it. */
  const isInLine = ({ runId }: Sending): boolean => isBusy() && !stops.has(runId);

  /**
   * Asks about it unless the page hears of it by then: its line may be with another server than the
   * one that has it. Who has it says so when it is sent once more. Else it was lost.
   */
  const checkOn = (sending: Sending, millis: number): void => {
    const checkAt = Date.now() + millis;
    // It asks sooner already.
    if (checkAt > (sending.checkAt ?? checkAt)) return;
    clearTimeout(sending.timer);
    sending.checkAt = checkAt;
    sending.timer = setTimeout(() => {
      sending.checkAt = undefined;
      if (going.has(sending.runId)) return;
      // What is being written would go with the line.
      if (!reading?.isOfChat || !isInLine(sending)) return refresh();
      isNew(sending);
      post();
    }, millis);
  };

  /** The server has it. */
  const arrive = (sending: Sending, lastEventId?: string): void => {
    // The line of the chat may have said more already.
    if (sending.state === 'settled') return;
    sending.state = 'arrived';
    if (lastEventId) sending.eventId = partsOf(lastEventId)[2];
    checkOn(sending, UNHEARD);
    sendings = [...sendings];
    ring();
  };

  /** Lets go of the sendings that `messages` have, or that have nothing to decide any more. */
  const settleKnown = (): void => {
    for (const sending of sendings) {
      // Another run may take it: from then on it is known only by the id of its event.
      sending.eventId =
        messages.find(({ runId }) => runId === sending.runId)?.id ?? sending.eventId;
      if (!isShown(messages, sending)) continue;
      // Whatever the answer to it would say.
      if (isPosted(sending)) sending.line.abort();
      if (isIn(messages, sending)) settle(sending);
      else arrive(sending);
      sending.lost = undefined;
      sending.patient = undefined;
      sending.resolve();
      ring();
    }
  };

  /** Applies an event, and keeps account of the runs. */
  const take = (event: FollowedEvent & ChatEventLike): void => {
    const { name, meta } = event;
    const { runId, eventId } = meta;
    const isLost = isCutOff(event);
    // The user knows.
    if (isLost && !going.has(runId)) return;
    if (isLost) lost = event;
    // Nobody knows how a run ended that is lost: that takes back what was being written, no more.
    messages = applyChatEvent(messages, isLost ? { name: RunEndName.completed } : event);
    settleKnown();
    if (meta.parentRunId !== undefined || isChildContext(meta.contextId)) return;
    for (const [waiting, itsEvent] of going) {
      if (itsEvent === eventId && waiting !== runId) isTaken(waiting);
    }
    if (isRunEnd(event)) end(event);
    else if (name === RUN_QUEUED) {
      // The chat may have it already, when the server that says so has not heard of that yet: in a run
      // that has just taken it, or in this one, on another server that the page has sent it to.
      const hasIt = messages.some(
        (it) =>
          it.role === 'user' &&
          (it.id === meta.causationId || it.runId === runId) &&
          !isWaiting(it),
      );
      if (hasIt) isTaken(runId);
      else goesOn(runId, meta.causationId as string);
    } else if (!over.has(runId)) goesOn(runId, true);
  };

  /** Another run has what this one was to begin with. */
  const isTaken = (waiting: string): void => {
    going.delete(waiting);
    over.add(waiting);
  };

  const goesOn = (runId: string, how: true | string): void => {
    // Whatever became of the run before. What the user did in vain stays until this one is over.
    if (!going.has(runId) && error?.kind === 'failed') error = undefined;
    going.set(runId, how);
  };

  const end = (event: FollowedEvent & RunEndEvent): void => {
    const { runId } = event.meta;
    const how = going.get(runId);
    going.delete(runId);
    ring();
    const reason = event.name === RunEndName.cancelled ? event.payload.reason : undefined;
    // It waited in a server that is gone: who has sent it sends it again.
    if (how !== true && reason === 'shutdown') return;
    over.add(runId);
    // The server where another one waits may have been replaced meanwhile, and nobody says so.
    for (const it of sendings) if (hasArrived(it)) checkOn(it, NEXT);
    const sending = sendings.find((it) => it.runId === runId && hasArrived(it));
    // What it was to decide is on the page already.
    if (how !== undefined && how !== true && !sending) isStale = true;
    // Somebody who stopped it knows. After an interruption the chat goes on.
    const isKnown = reason === 'requested' || reason === 'interrupted';
    const failure = isKnown ? undefined : failureOf(event);
    if (sending) giveBack(sending, failure ?? STOPPED());
    // How it ended says nothing about a message that is on its way, or about another run.
    if (!isSending()) error = isRunning() ? undefined : failure;
  };

  /** The page has come to the server (again), and hears which runs that knows of. */
  const compare = ({ running, waiting }: ChatRuns): void => {
    const known = [...running, ...waiting];
    const before = doubts;
    const unknown = [...going.keys()].filter((runId) => !known.includes(runId));
    for (const sending of sendings) {
      if (!hasArrived(sending) || known.includes(sending.runId)) continue;
      if (isInLine(sending)) checkOn(sending, SOON);
      else unknown.push(sending.runId);
    }
    doubts = unknown.join();
    // Something was over before its turn, or its end is about to come. Or it waits on another server.
    if (doubts && doubts !== before) isStale = true;
    else if (doubts) checkIn(unknown.some((runId) => stops.has(runId)) ? SOON : UNHEARD);
    for (const runId of known) {
      // Of one that waits, the event is known already when it is said a second time on the same line.
      goesOn(runId, running.includes(runId) || going.get(runId) || '');
      over.delete(runId);
    }
  };

  /**
   * Asks how the chat stands if there is something then whose end nobody tells the page: it waits on
   * another server than that of the line, or that one knows nothing of it.
   */
  const checkIn = (millis: number): void => {
    clearTimeout(check);
    if (!session) return;
    check = setTimeout(() => {
      const isAnyWaiting =
        sendings.some(hasArrived) || [...going.values()].some((it) => it !== true);
      if (doubts || isAnyWaiting) refresh();
    }, millis);
  };

  /** Whether the page may hang up: nothing goes on, and nobody waits for something to begin. */
  const isDone = (): boolean => {
    if (going.size > 0 || isPosting || sendings.some(isOpen)) return false;
    if (!isFollowing) return true;
    // Somebody may want to know when a task is over.
    return (
      isHidden() &&
      !isSending() &&
      !callsIn(messages).some(({ background }) => background === 'running')
    );
  };

  /**
   * Follows the chat from the position `after` on, until nothing goes on any more, or for as long as
   * the page is open. Resolves with whether the chat has to be loaded again.
   */
  const followChat = async (after: string): Promise<boolean> => {
    const line = new AbortController();
    if (isStale) line.abort();
    reading = { line, isOfChat: true };
    post();
    const how = { ...options, lastEventId: after, signal: line.signal };
    try {
      for await (const { events } of follow(url, how, { isOfChat: true })) {
        for (const event of events) {
          if (event.name === CHAT_RUNS) compare(event.payload as ChatRuns);
          else take(event);
        }
        post();
        if (isStale || isDone()) break;
        update();
      }
    } catch (reason) {
      // The chat does not have the event any more.
      if (asChatError(reason).status !== 404 || doubts === after) throw reason;
      doubts = after;
      isStale = true;
    }
    return isStale && session !== undefined;
  };

  /** Loads the chat again, now or as soon as the page has read what it reads. */
  const refresh = (): void => {
    if (!session) {
      giveUp();
      update();
      return;
    }
    // An answer that is on its way may be from before whatever has happened now.
    isStale = true;
    if (!reading?.isOfChat) {
      isLooking = true;
      work();
    } else if (!asking) reading.line.abort();
  };

  /** Asks how the chat stands; `undefined` when that is not known, and nobody is told. */
  const ask = async (isQuiet: boolean) => {
    const line = new AbortController();
    asking = { line, isQuiet };
    const isAborted = (): boolean => line.signal.aborted;
    try {
      return await insist(
        () => readChat(url, line.signal, options, loaded?.tag),
        () => line.signal,
        (lost) => isWorthATry(lost) && !isQuiet && !isAborted(),
      );
    } catch (reason) {
      if (isAborted() || (isQuiet && isWorthATry(reason as ChatError))) return undefined;
      throw reason;
    } finally {
      asking = undefined;
    }
  };

  /**
   * Loads the chat, and follows it as long as something goes on. When it `isQuiet`, only what has
   * changed is told: not that the server cannot be reached just now. What has arrived has to be in the
   * chat.
   *
   * With `queued`, that is a message that waits, and the page reads the stream of its run. The chat
   * says what it waits for, if this server knows of it: otherwise `false`.
   */
  const load = async (isQuiet = false, queued?: Sending): Promise<boolean> => {
    for (let isFirst = true; ; isFirst = false) {
      if (!session) return true;
      isStale = false;
      const arrived = sendings.filter(hasArrived);
      // What the server has of this page has to come out, unless the stream of its run tells.
      const isAwaited = isFollowing || (!queued && arrived.length > 0);
      const answered = await ask(isQuiet && isFirst && !isAwaited);
      if (!answered) return false;
      const { chat, tag } = answered;
      if (queued && isFirst) {
        const { runId } = queued;
        if (!chat?.messages.some((it) => it.runId === runId && isWaiting(it))) return false;
        queued.line.abort();
      }
      if (chat) loaded = { ...chat, tag: tag ?? undefined };

      // Without what was being written: the line begins after it.
      const before = applyChatEvent(messages, { name: RunEndName.completed });
      messages = chat && asLoaded(chat.messages) !== asLoaded(before) ? chat.messages : before;
      going.clear();
      for (const message of messages) {
        if (isWaiting(message) && message.runId) going.set(message.runId, message.id);
      }
      const { after, lastEventId } = loaded as Loaded;
      const runId = lastEventId === undefined ? undefined : partsOf(lastEventId)[1];
      // More has happened in it since: a server has it again.
      if (lost && ![after, lastEventId].includes(lost.lastEventId)) over.delete(lost.meta.runId);
      if (runId !== undefined && !going.has(runId) && !(isQuiet && over.has(runId))) {
        going.set(runId, true);
      }
      if (isBehind || going.size > 0 || messages !== before) error = undefined;
      isBehind = false;
      isLoading = false;
      settleKnown();
      for (const sending of arrived) {
        if (sending.state !== 'arrived' || isShown(messages, sending)) continue;
        // It was stopped before its turn, by the user or on another page.
        if (stops.has(sending.runId) || over.has(sending.runId)) giveBack(sending, STOPPED());
        else {
          // It waited in a server that is gone, or one has not begun it yet.
          sending.lost = MISSING();
          isReady(sending);
        }
      }
      sendAgain();
      if (isDone() && !isStale) return true;
      update();
      if (!(await followChat(after))) return true;
      // Whatever the tag says: the page has shown something that is not so.
      loaded = undefined;
    }
  };

  /** Sends it, and reads the stream of the run that it begins. */
  const answer = async (sending: Sending): Promise<void> => {
    const { runId, line } = sending;
    const how = { ...options, start: sending.event, signal: line.signal };
    const once = { key: runId, maySendAgain: () => !stops.has(runId) };
    let last: (FollowedEvent & RunEndEvent) | undefined;
    for await (const piece of follow(withIds(url, 'run', runId), how, { once })) {
      const { events, lastEventId } = piece;
      // A server has it. When that is gone, the next one has it, with another id.
      const isNext = sending.state === 'arrived' && events.length === 0;
      if (isPosted(sending) || isNext) {
        arrive(sending, lastEventId);
        const [contextId, first = runId] = lastEventId ? partsOf(lastEventId) : [];
        const { event, eventId } = sending;
        const others = isNext ? messages.filter((message) => message.runId !== runId) : messages;
        if (!decidedBy(sending) && eventId && isBeforeRun(lastEventId)) {
          // It has no place in the chat yet: the page keeps it until then.
          const meta = { runId, contextId, causationId: eventId };
          messages = applyChatEvent(others, { name: RUN_QUEUED, payload: { event }, meta });
          goesOn(runId, eventId);
        } else if (first === runId || !decidedBy(sending)) {
          messages = applyChatEvent(others, { ...event, meta: { runId, contextId, eventId } });
          settle(sending);
          goesOn(runId, true);
        } else {
          // Somebody else has decided before, and more may have happened since. This stream begins with
          // their decision: until that comes, the page shows its own.
          goesOn(first, true);
          isLooking = true;
        }
        sending.resolve();
        reading = { line, isOfChat: false };
        // What the user has sent is on its way also when the page is left, but only up to here.
        if (!session || isLoading) line.abort();
        post();
      }
      events.forEach(take);
      last = events.find(isTheEnd);
      if (last) break;
      update();
      if (!events.some(({ name }) => name === RUN_QUEUED)) continue;
      // What the run before it does is not among its events.
      isLooking = true;
      if (await load(true, sending)) return;
    }
    if (line.signal.aborted || isPosted(sending)) return;
    // Nor is what the run does that it had to make way for. And the turn may not be over with it: the
    // run of another tab may go on with that.
    isLooking ||=
      (last?.name === RunEndName.cancelled && last.payload.reason === 'interrupted') ||
      sendings.some(isOpen) ||
      (!error && turnOf(messages) === 'running');
  };

  /** Sends it, and no more: what comes of it is among the events of the chat. */
  const hand = async (sending: Sending): Promise<void> => {
    const { runId, line } = sending;
    const response = await request(
      withIds(url, 'run', runId),
      {
        method: 'POST',
        signal: line.signal,
        // Over those of the page.
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(sending.event),
        idempotencyKey: runId,
      },
      options,
    );
    const text = await textOf(response, line.signal).catch(() => '');
    const run = parseJson(text) as AcceptedRun | null | undefined;
    // After a 202 the server has it, whatever becomes of the rest of the answer.
    if (response.status !== 202 && !run?.runId) throw notOurs(response);
    arrive(sending, run?.lastEventId);
    sending.lost = undefined;
    sending.resolve();
    settleKnown();
    update();
    // The page may have heard that it is over before it heard this, and nobody says it again.
    const isOver = stops.has(runId) || over.has(runId);
    if (isOver && (sending.state as string) === 'arrived') refresh();
  };

  /** Brings what the user sent to the server, once. */
  const deliver = async (sending: Sending, send: typeof answer): Promise<void> => {
    const { line } = sending;
    // That before it may have to be stopped first.
    for (const [stopped, done] of stops) if (!over.has(stopped)) await done.catch(() => {});
    if (sending.state !== 'waiting') return;

    clearTimeout(sending.timer);
    sending.state = 'posted';
    sending.patient ??= patience();
    try {
      await insist(
        async () => {
          await send(sending);
          if (!isPosted(sending)) return;
          throw line.signal.aborted
            ? new ChatError('disconnected', 'The connection was lost')
            : new ChatError('refused', 'The server began no run');
        },
        () => bell.signal,
        (reason) =>
          // A run that awaits a decision does not take long: neither does one that is in its way.
          (isWorthATry(reason) ||
            (reason.code === IN_ITS_WAY && decidedBy(sending) !== undefined)) &&
          // Also when the page is closed, if the user was told that it has arrived.
          (session !== undefined || sending.isAccepted === true) &&
          !sending.stopped &&
          isPosted(sending),
        sending.patient,
        sending.lost,
      );
    } catch (reason) {
      let lost = reason as ChatError;
      if (!isPosted(sending)) {
        // The line of the chat has said it meanwhile. Or the page was reading what comes of it.
        if (send === hand) return;
        throw lost;
      }
      // It was only the answer that got lost.
      const isThere = lost.code === 'run_id_in_use';
      if (isThere || (sending.stopped && isWorthATry(lost))) {
        // Once its run is stopped, the chat says whether it has arrived.
        if (!isThere) sending.state = 'lost';
        ring();
        try {
          if (!isThere) await sending.stopped;
          sending.lost = isThere ? undefined : MISSING();
          arrive(sending);
          update();
          return refresh();
        } catch (failure) {
          lost = failure as ChatError;
        }
      }
      if (lost.code === IN_ITS_WAY) {
        lost = BUSY();
        // The page did not know of the run that is in its way.
        isLooking = true;
      }
      giveBack(sending, lost);
      update();
    }
  };

  /** What is to be sent next, if it may be: in their order, and a decision not while a run goes on. */
  const nextToSend = (): Sending | undefined => {
    const next = sendings.find((it) => it.state !== 'arrived' && !isKept(it));
    if (next?.state !== 'waiting' || (decidedBy(next) && going.size > 0)) return undefined;
    return next;
  };

  /** Whether the page sends beside what it reads. */
  const isBeside = (): boolean => isFollowing || (reading !== undefined && isBusy());

  /** Sends what is to be sent beside what the page reads, one after the other. */
  const post = async (): Promise<void> => {
    if (isPosting) return;
    for (let next = nextToSend(); next && isBeside(); next = nextToSend()) {
      isPosting = true;
      await deliver(next, hand);
      isPosting = false;
      // Nobody tells what comes of it.
      if (!reading) isLooking = true;
    }
    work();
  };

  /** Does one thing after the other, as long as there is something to do. */
  const work = async (): Promise<void> => {
    if (isWorking) return;
    isWorking = true;
    for (;;) {
      const sending = isFollowing || isPosting ? undefined : nextToSend();
      try {
        if (session && isLoading) await load();
        // Whoever has to send something again is told that first.
        else if (session && isLooking && (!sending || sendings.some(isOpen))) {
          isLooking = false;
          await load(true);
        } else if (sending) await deliver(sending, answer);
        else break;
      } catch (reason) {
        loseSight(asChatError(reason));
      }
      reading = undefined;
      going.clear();
      // It would say that all is over, for a moment.
      if (!isLooking || !session) update();
    }
    isWorking = false;
    if (!isFollowing) return;
    // It had to wait for a run, but the page has lost sight of that.
    if (nextToSend()) return post();
    const { status = 0 } = error ?? {};
    // It goes on without the user, unless the server has said that it does not want that.
    clearTimeout(pause);
    if (session && (status < 400 || status >= 500)) pause = setTimeout(look, PAUSE);
  };

  const look = (): void => {
    if (!session) return;
    // A server may take now what none took before: the user may have logged in elsewhere.
    if (reading && (isHidden() || !sendings.some(isKept))) {
      if (isDone()) reading.line.abort();
      return;
    }
    if (isRunning() || isLoading || asking || isHidden()) return;
    refresh();
  };

  const loadAnew = (): void => {
    isLoading = true;
    error = undefined;
    sendAgain();
    update();
    work();
  };

  const open = (): void => {
    if (session) return;
    session = new AbortController();
    for (const type of ['visibilitychange', 'focus', 'online']) {
      globalThis.addEventListener?.(type, look, { signal: session.signal });
    }
    loadAnew();
  };

  const close = (): void => {
    if (!session) return;
    session.abort();
    session = undefined;
    clearTimeout(pause);
    clearTimeout(check);
    asking?.line.abort();
    reading?.line.abort();
    reading = undefined;
    going.clear();
    isLoading = false;
    giveUp();
    ring();
    update();
  };

  const start = (event: ChatStartEvent, whole?: Promise<ChatStartEvent>): Promise<void> => {
    const arrived = new Promise<void>((resolve, reject) => {
      const sending: Sending = {
        runId: newId(),
        event,
        state: 'reading',
        isBehind: isBusy() || sendings.some(({ runId }) => !stops.has(runId)),
        line: new AbortController(),
        resolve: () => {
          sending.isAccepted = true;
          resolve();
        },
        reject,
      };
      sendings = [...sendings, sending];
      if (!whole) isReady(sending);
      whole?.then(
        (it) => {
          if (sending.state !== 'reading') return;
          sending.event = it;
          sendings = [...sendings];
          isReady(sending);
          update();
          goOn();
        },
        (reason) => {
          giveBack(sending, reason);
          update();
          goOn();
        },
      );
    });
    error = undefined;
    // It does not wait long for a look.
    const { line, isQuiet } = asking ?? {};
    if (isQuiet) setTimeout(() => line?.abort(), LOOK_LIMIT);
    update();
    goOn();
    return toldBySnapshot(arrived);
  };

  const goOn = (): void => {
    post();
    work();
  };

  /**
   * Asks the server to stop something, until it has, or `isOver`. Returns `false` when the server
   * knows nothing of it, unless it `mayCome` yet.
   */
  const cancel = async (
    target: string,
    isOver: () => boolean,
    mayCome = (): boolean => false,
  ): Promise<boolean> => {
    const ask = async (): Promise<boolean> => {
      if (isOver()) return true;
      // By now. The answer may come from before it has arrived, or after its end.
      const isKnown = !mayCome();
      try {
        const response = await request(target, { method: 'DELETE', keepalive: true }, options);
        const body = parseJson(await textOf(response)) as { cancelled?: true } | null | undefined;
        if (!body?.cancelled) throw notOurs(response);
        return true;
      } catch (reason) {
        const { status, message } = reason as ChatError;
        if (status !== 404) throw reason;
        if (isKnown) return false;
        throw new ChatError('disconnected', message, { status });
      }
    };
    return insist(ask, () => bell.signal);
  };

  /** Stops what a call has begun in the background, if the page shows that it is at work. */
  const stopTask = async (toolCallId: string): Promise<void> => {
    const isOver = (): boolean =>
      !callsIn(snapshot.messages).some(
        (call) => call.toolCallId === toolCallId && call.background === 'running',
      );
    if (isOver()) return;
    error = undefined;
    update();
    try {
      if (await cancel(withIds(url, 'call', toolCallId), isOver)) {
        const payload = { toolCallId, isError: true };
        stoppedTasks = [...stoppedTasks, { name: ChatEventName.taskFinished, payload }];
      } else {
        // It is over, or its server is gone: the chat says what came of it.
        refresh();
      }
    } catch (reason) {
      error = asChatError(reason);
      throw error;
    } finally {
      update();
    }
  };

  /** Stops runs that go on, or that may, with one request, and each of them once. */
  const stopAll = (runIds: ReadonlyArray<string>): Promise<unknown> => {
    const left = runIds.filter((runId) => !stops.has(runId));
    if (left.length > 0) {
      const mayCome = (): boolean =>
        left.some(
          (runId) => going.has(runId) || sendings.some((it) => it.runId === runId && isPosted(it)),
        );
      const isOver = (): boolean => left.every((runId) => over.has(runId));
      const stopped = cancel(withIds(url, 'run', ...left), isOver, mayCome).catch((reason) => {
        for (const runId of left) stops.delete(runId);
        const failure = asChatError(reason);
        // They go on, so what the user has sent since cannot.
        for (const sending of sendings) {
          if (sending.state === 'reading' || sending.state === 'waiting') {
            giveBack(sending, failure);
          }
        }
        error = failure;
        update();
        throw failure;
      });
      for (const runId of left) stops.set(runId, stopped);
      stopped.then(() => checkIn(SOON)).catch(() => {});
    }
    return Promise.all(runIds.map((runId) => stops.get(runId)));
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      // Each has an entry of its own, also when the same function comes twice.
      const entry = (): void => listener();
      listeners.add(entry);
      open();
      return () => {
        if (listeners.delete(entry) && listeners.size === 0) close();
      };
    },
    send: (text, { files } = {}) => {
      open();
      // In the order in which the user has written them.
      sendAgain();
      const given = Array.from(files ?? []);
      const read = given.filter((file) => !(file instanceof Blob)) as ChatFile[];
      return start(
        userMessage(text, { files: read }),
        given.length === read.length
          ? undefined
          : readFiles(given).then((all) => userMessage(text, { files: all })),
      );
    },
    decide: (toolCallId, approved, reason) => {
      if (!awaits(snapshot.messages, toolCallId)) return Promise.resolve();
      open();
      return start(approvalDecided(toolCallId, approved, reason));
    },
    // It may be the handler of a click, and get the event of that.
    stop: ({ toolCallId }: { readonly toolCallId?: string } = {}) => {
      if (toolCallId !== undefined) return toldBySnapshot(stopTask(toolCallId));
      const all: Array<Promise<unknown>> = [];
      if (isRunning()) error = undefined;
      /** Those that wait first, or they would begin when the run before them is over. */
      const known: string[] = [];
      for (const sending of sendings) {
        const { state, runId } = sending;
        if (!isOpen(sending)) giveBack(sending, STOPPED());
        else if (state === 'arrived') known.push(runId);
        else {
          sending.stopped = stopAll([runId]);
          all.push(sending.stopped);
          // Also a large one, that is still on its way up.
          clearTimeout(sending.timer);
          sending.timer = setTimeout(() => sending.line.abort(), ANSWER_LIMIT);
        }
      }
      for (const [runId, it] of going) if (it === true) known.push(runId);
      if (known.length > 0) all.push(stopAll(known));
      ring();
      update();
      return toldBySnapshot(Promise.all(all).then(() => {}));
    },
    reload: () => {
      if (!session) return open();
      if (isRunning() || isLoading) return;
      asking?.line.abort();
      reading?.line.abort();
      loadAnew();
    },
    close,
  };
}

/** How the chat stood, without its messages. */
type Loaded = Omit<StoredChat, 'messages'> & { readonly tag: string | undefined };

/**
 * Does `work` until it works, for as long as a page tries. Throws the `ChatError` that it ended with.
 */
async function insist<T>(
  work: () => Promise<T>,
  signal: () => AbortSignal,
  isWorthIt = isWorthATry,
  patient = patience(),
  lost?: ChatError,
): Promise<T> {
  for (let reason = lost; ; ) {
    if (reason) {
      const isOver = !isWorthIt(reason) || !(await patient.wait(reason, signal(), lost && TRIES));
      if (isOver || !isWorthIt(reason)) throw reason;
    }
    try {
      return await work();
    } catch (failure) {
      reason = asChatError(failure);
    }
  }
}

/** What the server says when it takes nothing while a run goes on. */
const IN_ITS_WAY = 'conversation_busy';

const isHidden = (): boolean => globalThis.document?.visibilityState === 'hidden';

const BUSY = (): ChatError =>
  new ChatError('busy', 'A run is going on: stop() it, or wait for its end');

const MISSING = (): ChatError =>
  new ChatError('disconnected', 'The server had the message, but the chat does not');

const STOPPED = (): ChatError => new ChatError('stopped', 'Stopped before the server had it');

/** Something on the way says that all is well, e.g. the page of a login that a request was led to. */
const notOurs = ({ status }: Response): ChatError =>
  new ChatError('refused', 'The answer does not come from a chatEndpoint', { status });

/** Nobody has to wait for the promise: what goes wrong is in the snapshot. */
function toldBySnapshot<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

const asChatError = (reason: unknown): ChatError =>
  reason instanceof ChatError ? reason : new ChatError('failed', String(reason), { cause: reason });

const withIds = (url: string, name: 'run' | 'call', ...ids: string[]): string =>
  ids.reduce(
    (to, id) => `${to}${to.includes('?') ? '&' : '?'}${name}=${encodeURIComponent(id)}`,
    url,
  );

/**
 * What a position says: `<contextId>/<runId>/<eventId>`. With a `~` before the last one it is the
 * place before that event.
 */
const partsOf = (lastEventId: string): string[] =>
  lastEventId
    .replace(/\/~([^/]*)$/, '/$1')
    .split('/')
    .map(decodeURIComponent);

/** To compare: without what sub-agents say, which only those see who follow the run. */
const asLoaded = (messages: ReadonlyArray<ChatMessage>): string =>
  JSON.stringify(messages, (key, value) => (key === 'messages' ? undefined : value));

/** How the chat stands: one that waits or goes on may have a report behind it. */
function turnOf(messages: ReadonlyArray<ChatMessage>): string {
  const all = messages.map((message) => (message.role === 'user' ? 'user' : message.status));
  if (all[all.length - 1] === 'user') return 'running';
  return (['awaiting-approval', 'running'] as const).find((it) => all.includes(it)) ?? 'done';
}

/** Why the run has no answer. */
function failureOf(end: RunEndEvent): ChatError | undefined {
  if (end.name === RunEndName.failed) {
    const { error: failure } = end.payload;
    return new ChatError('failed', `The run failed: ${failure.message}`, { failure });
  }
  return end.name === RunEndName.cancelled
    ? new ChatError('failed', `The run was cancelled: ${end.payload.reason}`)
    : undefined;
}

/** The chat, unless it is still what it was when it had the `tag`. */
async function readChat(
  url: string,
  signal: AbortSignal,
  options: ChatRequestOptions,
  known: string | undefined,
): Promise<{ readonly chat?: StoredChat; readonly tag?: string | null }> {
  const headers = known === undefined ? undefined : { 'If-None-Match': known };
  const response = await request(url, { method: 'GET', signal, headers }, options);
  if (response.status === 304) return {};
  const chat = parseJson(await textOf(response, signal)) as StoredChat | null | undefined;
  if (Array.isArray(chat?.messages)) return { chat, tag: response.headers.get('etag') };
  throw notOurs(response);
}
