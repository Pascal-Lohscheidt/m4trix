import { applyChatEvent, type ChatEventLike } from './apply-chat-event.js';
import { ChatError } from './chat-error.js';
import { readFiles } from './chat-files.js';
import type { ChatMessage, ChatToolPart } from './chat-message.js';
import {
  ANSWER_LIMIT,
  type ChatRequestOptions,
  newId,
  parseJson,
  patience,
  request,
  textOf,
} from './chat-request.js';
import { ChatEventName, RUN_QUEUED, RunEndName } from './event-names.js';
import { type FollowRunOptions, follow, isCutOff, isTheEnd } from './follow-run.js';
import {
  approvalDecided,
  type ChatFile,
  type ChatStartEvent,
  type RunEndEvent,
  userMessage,
} from './page-events.js';
import type { StoredChat } from './stored-chat.js';

// This file goes into browser bundles.

/**
 * - `loading`: the messages are not there yet, or not all of them.
 * - `ready`: the user may write.
 * - `running`: something was sent, or a run is going on. `send` is refused, `stop()` ends it.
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
  /** With what was just sent, and the text that is being written. */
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
   * It rejects with a `ChatError` when the message was not taken, and is no longer in `messages`
   * then: put the text back where the user can send it again.
   *
   * - `busy`: a run is going on, so nothing was sent. When the page knows that already, `send`
   *   throws it. After `stop()` you may send at once: the message waits for the end of the run.
   * - `stopped`: `stop()` came before the server had it.
   * - `disconnected`: the server could not be reached for a minute; a large message has more time.
   *   It may have arrived all the same: `reload()` shows it then.
   * - `refused`: the server does not want it, or a file could not be read.
   *
   * The snapshot has the last two as its `error`.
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
   * The promise is that of `send`, but it waits for a run that is going on.
   */
  readonly decide: (toolCallId: string, approved: boolean, reason?: string) => Promise<void>;
  /**
   * Stops the run that is going on. A message that has not arrived yet is not sent any more.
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
  /** Loads the chat again, e.g. after it `failed`. Does nothing while the page follows a run. */
  readonly reload: () => void;
  /**
   * Stops following the chat, not its run: that goes on for the `reconnectWindow` of the server.
   * What was sent is still brought to the server, but not again and again. Subscribing, sending or
   * `reload()` opens the chat again.
   */
  readonly close: () => void;
};

/** A message or a decision that is not among those of the server yet. The page shows it. */
type Sending = {
  readonly runId: string;
  /** Without the files that are still being read. */
  event: ChatStartEvent;
  /**
   * - `reading`: its files are being read.
   * - `waiting`: for its turn. Nobody has it.
   * - `posted`: on its way. Nobody knows whether it has arrived.
   * - `lost`: the same, and it is not sent again.
   * - `arrived`: the server has it, but `messages` do not show it yet.
   * - `settled`: `messages` have it, or the user has it back.
   */
  state: 'reading' | 'waiting' | 'posted' | 'lost' | 'arrived' | 'settled';
  /** Aborted to hang up: on the request, and on the stream that answers it. */
  readonly line: AbortController;
  /** How stopping it goes, once the user has asked for that: from then on it is not sent (again). */
  stopped?: Promise<unknown>;
  /** Ends its state when that lasts too long. */
  timer?: ReturnType<typeof setTimeout>;
  readonly resolve: () => void;
  readonly reject: (reason: ChatError) => void;
};

/** How long a message waits for a look at the server: it may say that a run is going on. */
const LOOK_LIMIT = 1_000;

/** How long it waits for its turn, whatever is in its way. */
const TURN_LIMIT = 120_000;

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
 * server too. Then it loads the messages and follows the run that is going on, if there is one: a
 * reload in the middle of an answer goes on where the page was. A lost connection is taken up
 * again, and what was lost on the way to the server is sent again, never twice. It tries for up to a
 * minute, then the status is `failed`. When the user comes back to the page it looks for what has
 * happened elsewhere, e.g. in another tab.
 */
export function createChat({ url, ...options }: CreateChatOptions): Chat {
  /*
   * What the page shows is made of two things: `messages`, which are the server's and change with
   * what it says, and on top of them `sendings`, what the user did that is not among them yet.
   *
   * One thing after the other is asked of the server (`work`): how the chat stands, or to take a
   * sending. Each goes on for as long as the run lasts that comes of it. Only stopping a run goes
   * on beside that.
   */
  let messages: ReadonlyArray<ChatMessage> = [];
  let sendings: ReadonlyArray<Sending> = [];
  /** What `messages` were when they were loaded last: to ask whether they still are. */
  let loaded: { readonly tag: string; readonly lastEventId?: string } | undefined;
  /** The run whose events come. */
  let followed: string | undefined;
  /** The line of its stream, when it was begun here. */
  let answering: AbortController | undefined;
  /** The runs that have ended for this page: it does not follow one again by itself. */
  const over = new Set<string>();
  /** The runs that the user has stopped, with how that goes. */
  const stops = new Map<string, Promise<unknown>>();
  /** That the tasks are over which the user has stopped: the chat only says so once its agent does. */
  let stoppedTasks: ReadonlyArray<ChatEventLike> = [];

  let error: ChatError | undefined;
  /** The page may have missed something of the chat: a look at the server solves that. */
  let isBehind = false;

  /** There as long as the chat is open. Aborted when it is closed. */
  let session: AbortController | undefined;
  let isWorking = false;
  /** The chat has to be loaded, and the page says so. */
  let isLoading = true;
  /** The same, but nobody is told. */
  let isLooking = false;
  /** The last request for the chat, and whether it may be cut short. */
  let asking: { readonly line: AbortController; readonly isQuiet: boolean } | undefined;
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

  /** What the user sent, and of which nobody knows yet what comes of it. */
  const pending = (): ReadonlyArray<Sending> => sendings.filter(({ state }) => state !== 'arrived');
  const isSending = (): boolean => pending().length > 0;

  const isRunning = (): boolean => followed !== undefined || isSending();

  const statusWith = (shown: ReadonlyArray<ChatMessage>): ChatStatus => {
    if (session && isRunning()) return 'running';
    if (isLoading) return 'loading';
    if (error) return 'failed';
    return turnOf(shown) === 'awaiting-approval' ? 'awaiting-approval' : 'ready';
  };

  const update = (): void => {
    const { messages: before } = snapshot;
    const [, sendingsBefore] = shownFrom;
    let shown = before;
    const from = [messages, sendings, stoppedTasks] as const;
    if (from.some((it, index) => it !== shownFrom[index])) {
      const own = [...sendings.map(({ event }) => event), ...stoppedTasks];
      shown = own.reduce(applyChatEvent, messages);
      // With something of the user on top, not all that happens below it can be seen.
      if ((sendingsBefore[0] ?? sendings[0]) && isEqual(shown, before)) shown = before;
      shownFrom = from;
    }
    const status = statusWith(shown);
    if (shown === before && status === snapshot.status && error === snapshot.error) return;
    snapshot = { messages: shown, status, ...(error && { error }) };
    for (const listener of [...listeners]) listener();
  };

  /** The page does not know how the chat goes on. */
  const loseSight = (reason: ChatError): void => {
    isBehind = true;
    isLoading = false;
    // It says nothing about a message that is on its way.
    if (!isSending()) error = reason;
  };

  const settle = (sending: Sending): void => {
    clearTimeout(sending.timer);
    sending.state = 'settled';
    sendings = sendings.filter((other) => other !== sending);
  };

  /** The user has it back. */
  const giveBack = (sending: Sending, reason: ChatError): void => {
    if (sending.state === 'settled') return;
    settle(sending);
    sending.reject(reason);
    // Nothing is wrong with the chat, and the user knows of the other run, or has pressed stop.
    if (reason.kind === 'busy' || reason.kind === 'stopped') return;
    error = reason;
    // It may have arrived all the same.
    isBehind = reason.kind === 'disconnected';
  };

  /** The server has it, and goes on with it. */
  const arrive = (sending: Sending): void => {
    clearTimeout(sending.timer);
    sending.state = 'arrived';
    followed = sending.runId;
    ring();
  };

  /** Lets go of the sendings that `messages` have, or that have nothing to decide any more. */
  const settleKnown = (): void => {
    for (const sending of sendings) {
      if (!isIn(messages, sending)) continue;
      settle(sending);
      sending.resolve();
    }
  };

  /** Applies the events of a run, up to its end. */
  const watch = async (
    runId: string,
    how: FollowRunOptions & { readonly signal: AbortSignal },
    sending?: Sending,
  ): Promise<void> => {
    let end: RunEndEvent | undefined;
    let current = runId;
    const target = sending ? withId(url, 'run', runId) : url;
    const once = { key: runId, maySendAgain: () => !stops.has(runId) };
    for await (const { events, lastEventId } of follow(target, { ...options, ...how }, once)) {
      if (sending?.state === 'posted') {
        const [contextId, first = runId, eventId] = lastEventId ? partsOf(lastEventId) : [];
        arrive(sending);
        if (first === runId || !decidedBy(sending)) {
          const meta = { runId, contextId, eventId };
          messages = applyChatEvent(messages, { ...sending.event, meta });
          settle(sending);
        } else {
          // Somebody else has decided before, and more may have happened since. This stream begins with
          // their decision: until that comes, the page shows its own.
          followed = first;
          isBehind = true;
        }
        sending.resolve();
        // What the user has sent is on its way also when the page is left, but only up to here.
        answering = sending.line;
        if (!session || isLoading) answering.abort();
      }
      messages = events.some(isCutOff)
        ? // Nobody knows how the run ended: that takes back what was being written, no more.
          applyChatEvent(messages, { name: RunEndName.completed })
        : events.reduce(applyChatEvent, messages);
      // What the run before it does is not among its events.
      if (events.some(({ name }) => name === RUN_QUEUED)) isBehind = true;
      settleKnown();
      // What steers is taken by a run that goes on already.
      const own = events.filter(({ meta }) => meta.parentRunId === undefined).pop();
      if (own) {
        current = own.meta.runId;
        followed &&= current;
      }
      end = events.find(isTheEnd);
      if (!end) update();
    }
    if (how.signal.aborted) return;
    if (!end) {
      // It waited in a server that is gone, and the user has stopped it since.
      if (sending?.state === 'settled') await load();
      return;
    }
    over.add(runId).add(current);
    ring();
    const reason = end.name === RunEndName.cancelled ? end.payload.reason : undefined;
    // Nor is what the run does that it had to make way for.
    if (reason === 'interrupted') isBehind = true;
    /** What was sent is not in the chat: its run ended before it had its turn. */
    const isGone = sending !== undefined && !isIn(messages, sending);
    // Somebody who stopped it knows. After an interruption the chat goes on.
    const isKnown = reason === 'requested' || (reason === 'interrupted' && !isGone);
    const failure = isKnown ? undefined : failureOf(end);
    // How it ended says nothing about a message that is on its way.
    if (!isSending()) error = failure;
    // The run is over, but the turn may not be: the run of another tab may go on with it.
    const goesOn = !failure && turnOf(messages) === 'running';
    // Whoever has to send something again is told that first.
    if (!goesOn && (!isBehind || isSending() || (failure && isGone))) return;
    await load({ isQuiet: true });
    // Nothing else has happened since.
    if (failure && followed === current && !isSending()) error = failure;
  };

  /**
   * Asks how the chat stands, and follows the run that is going on. When it `isQuiet`, only what
   * has changed is told: not that the server cannot be reached just now. What has arrived has to be
   * among the messages, now or in a moment.
   */
  const load = async ({ isQuiet = false } = {}): Promise<void> => {
    if (!session) return;
    const { signal } = session;
    const line = new AbortController();
    asking = { line, isQuiet };
    const patient = patience();
    let chat: StoredChat | { lastEventId?: string; messages?: undefined };
    for (;;) {
      let lost = MISSING();
      try {
        const read = await readChat(url, line.signal, options, loaded?.tag);
        chat = read.chat ?? { lastEventId: loaded?.lastEventId };
        const known = chat.messages ?? messages;
        const isMissing = sendings.some((it) => it.state === 'arrived' && !isIn(known, it));
        if (!isMissing || !(await patient.wait(lost, line.signal))) {
          if (read.chat) loaded = read.tag ? { ...read.chat, tag: read.tag } : undefined;
          break;
        }
      } catch (reason) {
        lost = asChatError(reason);
        if (line.signal.aborted || (isQuiet && lost.kind === 'disconnected')) return;
        if (lost.kind !== 'disconnected' || !(await patient.wait(lost, line.signal))) throw lost;
      }
      if (line.signal.aborted) return;
    }

    // Without what was being written: the stream begins after it.
    const before = applyChatEvent(messages, { name: RunEndName.completed });
    messages =
      chat.messages && asLoaded(chat.messages) !== asLoaded(before) ? chat.messages : before;
    const { lastEventId } = chat;
    const runId = lastEventId === undefined ? undefined : partsOf(lastEventId)[1];
    const isGoingOn = runId !== undefined && !(isQuiet && over.has(runId));
    if (isBehind || (isQuiet && (isGoingOn || messages !== before))) error = undefined;
    isBehind = false;
    isLoading = false;
    settleKnown();

    for (const sending of sendings) {
      // Nothing goes on any more that the user has stopped, and the chat does not have it.
      if (sending.state === 'lost') giveBack(sending, STOPPED());
      else if (sending.state === 'arrived') giveBack(sending, MISSING());
      // Somebody else was faster. A decision can wait: a run that awaits one does not take long.
      else if (isGoingOn && !stops.has(runId) && !decidedBy(sending)) giveBack(sending, BUSY());
    }
    if (!isGoingOn) return;
    followed = runId;
    update();
    await watch(runId, { lastEventId, signal });
  };

  /** Brings what the user sent to the server, once, and follows the run it starts. */
  const deliver = async (sending: Sending): Promise<void> => {
    const { runId, line } = sending;
    // One run at a time: that before it may have to be stopped first.
    for (const [stopped, done] of stops) if (!over.has(stopped)) await done.catch(() => {});
    if (sending.state !== 'waiting') return;

    clearTimeout(sending.timer);
    const patient = patience();
    let lost: ChatError;
    do {
      sending.state = 'posted';
      lost = new ChatError('refused', 'The server began no run');
      try {
        await watch(runId, { start: sending.event, signal: line.signal }, sending);
        if (line.signal.aborted) lost = new ChatError('disconnected', 'The connection was lost');
      } catch (reason) {
        lost = asChatError(reason);
        if (sending.state !== 'posted') throw lost;
      }
      if (sending.state !== 'posted') return;
      if (lost.code === 'run_id_in_use') {
        // It was only the answer that got lost. If its run is gone since, the user has it back.
        arrive(sending);
        update();
        return load().finally(sending.resolve);
      }
    } while (
      lost.kind === 'disconnected' &&
      mayTryAgain(sending) &&
      (await patient.wait(lost, bell.signal)) &&
      mayTryAgain(sending)
    );

    if (sending.stopped && lost.kind === 'disconnected') {
      // It may have arrived all the same. Once its run is stopped, the chat says whether it did.
      sending.state = 'lost';
      ring();
      try {
        await sending.stopped;
        await load();
      } catch (reason) {
        lost = asChatError(reason);
      }
    }
    giveBack(sending, lost);
  };

  const mayTryAgain = ({ stopped }: Sending): boolean => session !== undefined && !stopped;

  /** Does one thing after the other, as long as there is something to do. */
  const work = async (): Promise<void> => {
    if (isWorking) return;
    isWorking = true;
    for (;;) {
      const sending = sendings.find(({ state }) => state === 'waiting');
      try {
        if (session && isLoading) await load();
        else if (sending) await deliver(sending);
        else if (session && isLooking) {
          await load({ isQuiet: true }).finally(() => {
            isLooking = false;
          });
        } else break;
      } catch (reason) {
        loseSight(asChatError(reason));
      }
      followed = undefined;
      answering = undefined;
      update();
    }
    isWorking = false;
  };

  const look = (): void => {
    if (isRunning() || isLoading) return;
    if (globalThis.document?.visibilityState === 'hidden') return;
    isLooking = true;
    work();
  };

  const open = (): void => {
    if (session) return;
    session = new AbortController();
    isLoading = true;
    error = undefined;
    for (const type of ['visibilitychange', 'focus', 'online']) {
      globalThis.addEventListener?.(type, look, { signal: session.signal });
    }
    update();
    work();
  };

  const close = (): void => {
    if (!session) return;
    session.abort();
    session = undefined;
    asking?.line.abort();
    answering?.abort();
    followed = undefined;
    isLoading = false;
    isLooking = false;
    ring();
    update();
  };

  const start = (event: ChatStartEvent, whole?: Promise<ChatStartEvent>): Promise<void> => {
    const arrived = new Promise<void>((resolve, reject) => {
      const sending: Sending = {
        runId: newId(),
        event,
        state: 'reading',
        line: new AbortController(),
        resolve,
        reject,
      };
      const isReady = (): void => {
        if (sending.state !== 'reading') return;
        sending.state = 'waiting';
        sending.timer = setTimeout(() => {
          giveBack(sending, BUSY());
          update();
        }, TURN_LIMIT);
      };
      sendings = [...sendings, sending];
      if (!whole) isReady();
      whole?.then(
        (it) => {
          sending.event = it;
          sendings = [...sendings];
          isReady();
          update();
          work();
        },
        (reason) => {
          giveBack(sending, reason);
          update();
        },
      );
    });
    error = undefined;
    isLooking = false;
    if (asking?.isQuiet) {
      const { line } = asking;
      setTimeout(() => line.abort(), LOOK_LIMIT);
    }
    update();
    work();
    return toldBySnapshot(arrived);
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
    const patient = patience();
    while (!isOver()) {
      // By now. The answer may come from before it has arrived, or after its end.
      const isKnown = !mayCome();
      try {
        await request(target, { method: 'DELETE', keepalive: true }, options);
        return true;
      } catch (reason) {
        const lost = asChatError(reason);
        const isNotFound = lost.status === 404;
        if (isNotFound && isKnown) return false;
        if (!isNotFound && lost.kind !== 'disconnected') throw lost;
        if (!(await patient.wait(lost, bell.signal))) throw lost;
      }
    }
    return true;
  };

  /** Stops a run that is going on, or that may be. */
  const stopRun = (runId: string): Promise<unknown> =>
    cancel(
      withId(url, 'run', runId),
      () => over.has(runId),
      () =>
        followed === runId ||
        sendings.some((sending) => sending.runId === runId && sending.state === 'posted'),
    );

  /** Stops what a call has begun in the background, if the page shows that it is at work. */
  const stopTask = async (toolCallId: string): Promise<void> => {
    const isOver = (): boolean =>
      !hasCall(snapshot.messages, toolCallId, ({ background }) => background === 'running');
    if (isOver()) return;
    error = undefined;
    update();
    try {
      if (await cancel(withId(url, 'call', toolCallId), isOver)) {
        const payload = { toolCallId, isError: true };
        stoppedTasks = [...stoppedTasks, { name: ChatEventName.taskFinished, payload }];
      } else {
        // It is over, or its server is gone: the chat says what came of it.
        isBehind = true;
      }
    } catch (reason) {
      error = asChatError(reason);
      throw error;
    } finally {
      update();
    }
    if (isBehind) look();
  };

  const stopOnce = (runId: string): Promise<unknown> => {
    const known = stops.get(runId);
    if (known) return known;
    const stopped = stopRun(runId).catch((reason: unknown) => {
      stops.delete(runId);
      const failure = asChatError(reason);
      // It goes on, so what the user has sent since cannot.
      for (const sending of sendings) {
        if (sending.state === 'reading' || sending.state === 'waiting') giveBack(sending, failure);
      }
      error = failure;
      update();
      throw failure;
    });
    stops.set(runId, stopped);
    return stopped;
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
      const runs = [...pending().map(({ runId }) => runId), ...(followed ? [followed] : [])];
      if (runs.some((runId) => !stops.has(runId))) throw BUSY();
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
      if (followed !== undefined) all.push(stopOnce(followed));
      for (const sending of pending()) {
        if (sending.state === 'reading' || sending.state === 'waiting') {
          giveBack(sending, STOPPED());
          continue;
        }
        sending.stopped = stopOnce(sending.runId);
        all.push(sending.stopped);
        // Also a large one, that is still on its way up.
        clearTimeout(sending.timer);
        sending.timer = setTimeout(() => sending.line.abort(), ANSWER_LIMIT);
      }
      ring();
      update();
      return toldBySnapshot(Promise.all(all).then(() => {}));
    },
    reload: () => {
      if (!session) return open();
      if (isRunning() || isLoading) return;
      asking?.line.abort();
      isLoading = true;
      error = undefined;
      update();
      work();
    },
    close,
  };
}

const BUSY = (): ChatError =>
  new ChatError('busy', 'A run is going on: stop() it, or wait for its end');

const MISSING = (): ChatError =>
  new ChatError('disconnected', 'The server had the message, but the chat does not');

const STOPPED = (): ChatError => new ChatError('stopped', 'Stopped before the server had it');

/** Nobody has to wait for the promise: what goes wrong is in the snapshot. */
function toldBySnapshot<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

const asChatError = (reason: unknown): ChatError =>
  reason instanceof ChatError ? reason : new ChatError('failed', String(reason), { cause: reason });

/** The call that is decided; `undefined` for a message. */
const decidedBy = ({ event }: Sending): string | undefined =>
  event.name === ChatEventName.approvalDecided
    ? (event.payload as { toolCallId: string }).toolCallId
    : undefined;

const hasCall = (
  messages: ReadonlyArray<ChatMessage>,
  toolCallId: string,
  is: (call: ChatToolPart) => boolean,
): boolean =>
  messages.some(({ parts }) =>
    parts.some((part) => part.type === 'tool-call' && part.toolCallId === toolCallId && is(part)),
  );

const awaits = (messages: ReadonlyArray<ChatMessage>, toolCallId: string): boolean =>
  hasCall(messages, toolCallId, ({ state }) => state === 'awaiting-approval');

/** Whether the messages have it. A decision about a call that awaits none (any more) is nothing. */
function isIn(messages: ReadonlyArray<ChatMessage>, sending: Sending): boolean {
  const toolCallId = decidedBy(sending);
  if (toolCallId !== undefined && !awaits(messages, toolCallId)) return true;
  return messages.some(({ runId }) => runId === sending.runId);
}

const withId = (url: string, name: 'run' | 'call', id: string): string =>
  `${url}${url.includes('?') ? '&' : '?'}${name}=${encodeURIComponent(id)}`;

/**
 * What a position says: `<contextId>/<runId>/<eventId>`. With a `~` before the last one it is the
 * place before that event.
 */
const partsOf = (lastEventId: string): string[] =>
  lastEventId
    .replace(/\/~([^/]*)$/, '/$1')
    .split('/')
    .map(decodeURIComponent);

const isEqual = (one: unknown, other: unknown): boolean =>
  JSON.stringify(one) === JSON.stringify(other);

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
  const { status } = response;
  if (status === 304) return {};
  const chat = parseJson(await textOf(response, signal)) as StoredChat | null | undefined;
  if (Array.isArray(chat?.messages)) return { chat, tag: response.headers.get('etag') };
  // Such as the page of a login that the request was led to.
  throw new ChatError('refused', 'The server answered with something that is no chat', { status });
}
