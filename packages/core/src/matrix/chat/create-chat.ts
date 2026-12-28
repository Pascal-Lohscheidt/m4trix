import { applyChatEvent } from './apply-chat-event.js';
import { ChatError } from './chat-error.js';
import type { ChatMessage } from './chat-message.js';
import { type ChatRequestOptions, parseJson, pause, request, TRIES } from './chat-request.js';
import { RunEndName } from './event-names.js';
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
 */
export type ChatStatus = 'loading' | 'ready' | 'running' | 'awaiting-approval' | 'failed';

/** What a page shows. A new object after each change, and the same one until then. */
export type ChatSnapshot = {
  /** With what was just sent, and the text that is being written. */
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly status: ChatStatus;
  /** What went wrong last, until something is sent or loaded again. */
  readonly error?: ChatError;
};

export type CreateChatOptions = ChatRequestOptions & {
  /** Where the server has its `chatEndpoint`, with the id of the chat: `/api/chat?chat=42`. */
  readonly url: string;
};

/** A chat on a page (`createChat`). Its functions need no `this`: hand them over as they are. */
export type Chat = {
  readonly getSnapshot: () => ChatSnapshot;
  /**
   * Calls `listener` after each change, until you call what it returns. The first one opens the
   * chat, and when the last one is gone it is closed.
   */
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Sends a message of the user and follows the run it starts. It is in `messages` at once, and
   * taken back if it does not reach the server: then the promise rejects with the `ChatError` that
   * the snapshot has as well. It resolves as soon as the server has the message. One that was given
   * up because the server could not be reached may have arrived all the same: `reload()` shows it.
   *
   * Throws a `ChatError` (`busy`) and sends nothing while a run goes on. After `stop()` you may send
   * at once: the message waits for the end of the run.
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
   * The promise is that of `send`.
   */
  readonly decide: (toolCallId: string, approved: boolean, reason?: string) => Promise<void>;
  /** Stops the run that is going on. Resolves once the server has stopped it, or it was over. */
  readonly stop: () => Promise<void>;
  /** Loads the chat again, e.g. after it `failed`. Does nothing while a run goes on. */
  readonly reload: () => void;
  /**
   * Stops following the chat, not its run: that goes on for the `reconnectWindow` of the server.
   * What was sent is still brought to the server. Subscribing or sending opens the chat again.
   */
  readonly close: () => void;
};

/** What the server has not confirmed yet. */
type Sending = {
  readonly runId: string;
  /** Not there while its files are being read. */
  event: ChatStartEvent | undefined;
  hasArrived: boolean;
};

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
 * Nothing is sent before the first `subscribe` or `send`, so it may be made while rendering, on the
 * server too. Then it loads the messages and follows the run that is going on, if there is one: a
 * reload in the middle of an answer goes on where the page was. A lost connection is taken up
 * again, and what was lost on the way to the server is sent again, never twice. When the user comes
 * back to the page it looks for what has happened elsewhere, e.g. in another tab.
 */
export function createChat({ url, ...options }: CreateChatOptions): Chat {
  const listeners = new Set<() => void>();
  /** What the server has said. */
  let messages: ReadonlyArray<ChatMessage> = [];
  let unsent: ReadonlyArray<Sending> = [];
  /** The run being followed. */
  let followed: string | undefined;
  let isLoading = true;
  let isStopping = false;
  let error: ChatError | undefined;
  /** What went wrong is that the page does not know how the chat stands: another look solves it. */
  let isBehind = false;
  /** The runs that have ended for this page: it does not follow one again by itself. */
  const over = new Set<string>();
  let isLooking = false;
  /** Aborted when the chat is closed; there is a new one when it is opened again. */
  let session: AbortController | undefined;
  let snapshot: ChatSnapshot = { messages, status: 'loading' };
  /** Requests that read or start runs wait for each other. */
  let last: Promise<unknown> = Promise.resolve();

  const isRunning = (): boolean => followed !== undefined || unsent.length > 0;

  const statusWith = (shown: ReadonlyArray<ChatMessage>): ChatStatus => {
    if (isRunning()) return 'running';
    if (isLoading) return 'loading';
    if (error) return 'failed';
    return turnOf(shown) === 'awaiting-approval' ? 'awaiting-approval' : 'ready';
  };

  const update = (): void => {
    const shown = unsent.reduce(
      (all, { event }) => (event ? applyChatEvent(all, event) : all),
      messages,
    );
    const status = statusWith(shown);
    const { messages: before } = snapshot;
    if (shown === before && status === snapshot.status && error === snapshot.error) return;
    snapshot = { messages: shown, status, ...(error && { error }) };
    for (const listener of [...listeners]) listener();
  };

  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const done = last.then(task);
    last = done.catch(() => {});
    return done;
  };

  const fail = (reason: unknown, signal: AbortSignal): void => {
    if (signal.aborted) return;
    error = asChatError(reason);
    isBehind = false;
    isLoading = false;
    update();
  };

  /** It is among the messages of the server now, or given back. */
  const settle = (sending: Sending): void => {
    unsent = unsent.filter((other) => other !== sending);
  };

  /** Applies the events of a run, up to its end. */
  const watch = async (
    runId: string,
    how: Pick<FollowRunOptions, 'start' | 'lastEventId'>,
    { onBegin, signal }: { onBegin?: (startId: string) => void; signal: AbortSignal },
  ): Promise<void> => {
    let end: RunEndEvent | undefined;
    followed = runId;
    update();
    const target = how.start === undefined ? url : withRun(url, runId);
    try {
      for await (const { events, lastEventId } of follow(target, { ...options, ...how, signal })) {
        if (events.length === 0) onBegin?.(lastEventId as string);
        messages = events.some(isCutOff)
          ? // Nobody knows how the run ended: that takes back what was being written, no more.
            applyChatEvent(messages, { name: RunEndName.completed })
          : events.reduce(applyChatEvent, messages);
        end = events.find(isTheEnd);
        if (!end) update();
      }
      if (signal.aborted) return;
      isStopping = false;
      error = end && failureOf(end);
      over.add(runId);
      // The run is over, but the turn is not: that of another tab may go on with it.
      if (!error && turnOf(messages) === 'running') {
        await load(signal, { isQuiet: true });
      }
    } finally {
      if (followed === runId) followed = undefined;
    }
    update();
  };

  /**
   * Loads the chat and follows the run that is going on. When it `isQuiet`, only what has changed
   * is told: not that the server cannot be reached just now.
   */
  const load = async (
    signal: AbortSignal,
    { isQuiet = false, onLoad }: { isQuiet?: boolean; onLoad?: () => void } = {},
  ): Promise<void> => {
    let chat: StoredChat | undefined;
    for (let tries = 1; !chat; tries += 1) {
      try {
        chat = await readChat(url, signal, options);
      } catch (reason) {
        const { kind } = asChatError(reason);
        if (signal.aborted || (isQuiet && kind === 'disconnected')) return;
        if (kind !== 'disconnected' || tries > TRIES) throw reason;
        await pause(tries, signal);
      }
    }
    if (signal.aborted) return;
    const { lastEventId } = chat;
    const runId = lastEventId === undefined ? undefined : partsOf(lastEventId)[1];
    const isSame = asLoaded(chat.messages) === asLoaded(messages);
    if (!isSame) messages = chat.messages;
    if (!isQuiet || !isSame || isBehind) error = undefined;
    isLoading = false;
    onLoad?.();
    const isGoingOn = runId !== undefined && !(isQuiet && over.has(runId));
    if (isGoingOn) followed = runId;
    update();
    if (isGoingOn) await watch(runId, { lastEventId }, { signal });
  };

  const loadInTurn = (signal: AbortSignal, isQuiet: boolean): Promise<void> =>
    inTurn(() => load(signal, { isQuiet })).catch((reason: unknown) => {
      fail(reason, signal);
      isBehind = true;
    });

  const open = (): AbortSignal => {
    if (session) return session.signal;
    session = new AbortController();
    const { signal } = session;
    isLoading = true;
    isStopping = false;
    error = undefined;
    update();
    loadInTurn(signal, false);
    const look = (): void => {
      // Several of these come at once.
      if (isRunning() || isLoading || isLooking) return;
      if (globalThis.document?.visibilityState === 'hidden') return;
      isLooking = true;
      loadInTurn(signal, true).finally(() => {
        isLooking = false;
      });
    };
    for (const type of ['visibilitychange', 'focus', 'online']) {
      globalThis.addEventListener?.(type, look, { signal });
    }
    return signal;
  };

  const close = (): void => {
    session?.abort();
    session = undefined;
    followed = undefined;
  };

  /** Brings the event to the server, once, and follows the run it starts. */
  const deliver = async (sending: Sending, page: AbortSignal, onArrival: () => void) => {
    // What the user has sent is on its way also when the page is left: only then it may end.
    const reading = new AbortController();
    const leave = (): void => {
      if (sending.hasArrived) reading.abort();
    };
    const onBegin = (startId: string): void => {
      const [contextId, runId, eventId] = partsOf(startId);
      const meta = { contextId, runId, eventId };
      messages = applyChatEvent(messages, { ...(sending.event as ChatStartEvent), meta });
      settle(sending);
      onArrival();
      if (page.aborted) leave();
    };
    page.addEventListener('abort', leave);
    try {
      for (let tries = 1; ; tries += 1) {
        try {
          const how = { start: sending.event };
          return await watch(sending.runId, how, { onBegin, signal: reading.signal });
        } catch (reason) {
          const { kind, code } = asChatError(reason);
          if (code === 'run_id_in_use') {
            // It was only the answer that got lost.
            onArrival();
            return await load(page, { onLoad: () => settle(sending) });
          }
          // `follow` has tried long enough with a server that says it is stopping.
          const isOver = kind !== 'disconnected' || code === 'network_stopped' || tries > TRIES;
          if (sending.hasArrived || isOver || page.aborted) throw reason;
          await pause(tries, page);
        }
      }
    } finally {
      page.removeEventListener('abort', leave);
    }
  };

  const start = (event: ChatStartEvent | Promise<ChatStartEvent>): Promise<void> => {
    const page = open();
    const sending: Sending = {
      runId: newId(),
      event: isPromise(event) ? undefined : event,
      hasArrived: false,
    };
    unsent = [...unsent, sending];
    isStopping = false;
    error = undefined;
    const arrived = new Promise<void>((resolve, reject) => {
      const onArrival = (): void => {
        sending.hasArrived = true;
        resolve();
      };
      const bring = async (): Promise<void> => {
        try {
          sending.event = await event;
          update();
          await deliver(sending, page, onArrival);
        } finally {
          settle(sending);
        }
      };
      inTurn(bring).catch((reason: unknown) => {
        fail(reason, page);
        isBehind = sending.hasArrived;
        reject(asChatError(reason));
      });
    });
    update();
    return toldBySnapshot(arrived);
  };

  const stopRun = async (runId: string): Promise<void> => {
    const isGoingOn = (): boolean =>
      followed === runId || unsent.some((sending) => sending.runId === runId);
    for (let tries = 1; isGoingOn(); tries += 1) {
      try {
        await request(withRun(url, runId), { method: 'DELETE' }, options);
        return;
      } catch (reason) {
        const { kind, status } = asChatError(reason);
        // It may not have begun yet, or be over, which its stream tells soon.
        if (kind !== 'disconnected' && status !== 404) throw reason;
        await pause(Math.min(tries, 3));
      }
    }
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
      if (isRunning() && !isStopping) {
        throw new ChatError('busy', 'A run is going on: stop() it, or wait for its end');
      }
      const given = Array.from(files ?? []);
      return start(
        given.length === 0
          ? userMessage(text)
          : readFiles(given).then((read) => userMessage(text, { files: read })),
      );
    },
    decide: (toolCallId, approved, reason) => {
      const isAsked = snapshot.messages.some(({ parts }) =>
        parts.some(
          (part) =>
            part.type === 'tool-call' &&
            part.toolCallId === toolCallId &&
            part.state === 'awaiting-approval',
        ),
      );
      return isAsked ? start(approvalDecided(toolCallId, approved, reason)) : Promise.resolve();
    },
    stop: () => {
      const runs = new Set(unsent.map(({ runId }) => runId));
      if (followed !== undefined) runs.add(followed);
      isStopping = runs.size > 0;
      const stopped = Promise.all([...runs].map(stopRun)).then(
        () => {},
        (reason: unknown) => {
          isStopping = false;
          error = asChatError(reason);
          update();
          throw error;
        },
      );
      return toldBySnapshot(stopped);
    },
    reload: () => {
      const wasOpen = session !== undefined;
      const signal = open();
      if (!wasOpen || isRunning() || isLoading) return;
      isLoading = true;
      error = undefined;
      update();
      loadInTurn(signal, false);
    },
    close,
  };
}

/** Nobody has to wait for the promise: what goes wrong is in the snapshot. */
function toldBySnapshot<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

const isPromise = <T>(value: T | Promise<T>): value is Promise<T> => value instanceof Promise;

const asChatError = (reason: unknown): ChatError =>
  reason instanceof ChatError ? reason : new ChatError('failed', String(reason), { cause: reason });

/** `randomUUID` is not there on a page without https, such as a phone that looks at your laptop. */
const newId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

const withRun = (url: string, runId: string): string =>
  `${url}${url.includes('?') ? '&' : '?'}run=${encodeURIComponent(runId)}`;

/** What a position says: `<contextId>/<runId>/<eventId>`. */
const partsOf = (lastEventId: string): string[] => lastEventId.split('/').map(decodeURIComponent);

/** To compare: without what sub-agents say, which only those see who follow the run. */
const asLoaded = (messages: ReadonlyArray<ChatMessage>): string =>
  JSON.stringify(messages, (key, value) => (key === 'messages' ? undefined : value));

/** How the turn at the end of the messages stands. */
function turnOf(messages: ReadonlyArray<ChatMessage>): string {
  const message = messages[messages.length - 1];
  if (!message) return 'done';
  return message.role === 'user' ? 'running' : message.status;
}

/** Why the run has no answer. Somebody who stopped it knows. */
function failureOf(end: RunEndEvent): ChatError | undefined {
  if (end.name === 'm4trix:run.failed') {
    const { error: failure } = end.payload;
    return new ChatError('failed', `The run failed: ${failure.message}`, { failure });
  }
  return end.name === 'm4trix:run.cancelled' && end.payload.reason !== 'requested'
    ? new ChatError('failed', `The run was cancelled: ${end.payload.reason}`)
    : undefined;
}

async function readChat(
  url: string,
  signal: AbortSignal,
  options: ChatRequestOptions,
): Promise<StoredChat> {
  const response = await request(url, { method: 'GET', signal }, options);
  const text = await response.text().catch((cause: unknown) => {
    throw new ChatError('disconnected', 'The connection was lost', { cause });
  });
  const chat = parseJson(text) as StoredChat | null | undefined;
  if (Array.isArray(chat?.messages)) return chat;
  // Such as the page of a login that the request was led to.
  const { status } = response;
  throw new ChatError('refused', 'The server answered with something that is no chat', { status });
}

async function readFiles(files: ReadonlyArray<Blob | ChatFile>): Promise<ChatFile[]> {
  try {
    return await Promise.all(files.map((file) => (file instanceof Blob ? readFile(file) : file)));
  } catch (cause) {
    throw new ChatError('refused', 'A file could not be read', { cause });
  }
}

async function readFile(file: Blob & { readonly name?: string }): Promise<ChatFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return {
    data: btoa(binary),
    mediaType: file.type || 'application/octet-stream',
    ...(file.name && { filename: file.name }),
  };
}
