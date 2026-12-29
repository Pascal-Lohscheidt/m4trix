import { ChatError } from './chat-error.js';

// This file goes into browser bundles.

/** How a page asks the server. */
export type ChatRequestOptions = {
  /**
   * Headers of every request, such as a token. A function is asked before each one, reconnects
   * included, so it can give a new token when the old one has expired. If it throws, the request
   * fails with a `ChatError` (`refused`) and is not tried again.
   */
  readonly headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  /** Called in place of the global `fetch`, e.g. to send cookies to another origin. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

type Init = {
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /** By which the server knows the request again. One in the headers of the page goes before it. */
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  /** Sent also when the page is left at this moment. */
  readonly keepalive?: boolean;
};

/** An answer of a proxy, or of a server that is starting or has too much to do. */
const isTemporary = (status: number): boolean => [408, 429].includes(status) || status > 501;

/** The server failed: it may do so each time it gets that request, but it may have done it, too. */
const isServerError = ({ kind, status = 0 }: ChatError): boolean =>
  kind === 'refused' && status >= 500;

/** Whether the same request may work in a moment. */
export const isWorthATry = (lost: ChatError): boolean =>
  lost.kind === 'disconnected' || isServerError(lost);

/** How long a server may take to answer, and to go on with an answer. Then the line is dead. */
export const ANSWER_LIMIT = 30_000;

/** Nobody says how far an upload is. A line that is slower than this, in bytes per ms, is dead. */
const SLOWEST_UPLOAD = 10;

/** How often to try again before giving up, and for how long: as long as that takes at most. */
export const TRIES = 10;
const PATIENCE = 60_000;
const TRIES_TO_FAIL = 3;

/** In how many ms a server that has too much to do wants to be asked again. */
const pauses = new WeakMap<ChatError, number>();

/** For how long to go on after something was lost. Begins to count now. */
export function patience() {
  let tries = 0;
  let spent = 0;
  let from = Date.now();
  return {
    /** The server has said something. */
    reset: (): void => {
      tries = 0;
      spent = 0;
      from = Date.now();
    },
    /**
     * Waits before the next try: longer each time, not at the same time as other pages, and for as
     * long as the server has asked for. `false` at once when it was enough, which for a server that
     * fails is soon. Aborting `signal` ends the wait.
     */
    wait: async (
      lost: ChatError,
      signal?: AbortSignal,
      most = isServerError(lost) ? TRIES_TO_FAIL : TRIES,
    ): Promise<boolean> => {
      const longest = Math.min(10_000, 250 * 2 ** tries);
      const wait = (pauses.get(lost) ?? longest / 2) + (Math.random() * longest) / 2;
      tries += 1;
      // A computer that was asleep has not been trying all that time.
      spent += Math.min(ANSWER_LIMIT, Date.now() - from) + wait;
      if (tries > most || spent > PATIENCE) return false;
      await new Promise<void>((resolve) => {
        const end = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', end);
          resolve();
        };
        const timer = setTimeout(end, wait);
        signal?.addEventListener('abort', end);
      });
      from = Date.now();
      return true;
    },
  };
}

/** What `work` gives. Rejects with a `ChatError` when it fails, takes too long or is aborted. */
function inTime<T>(work: Promise<T>, limit: number, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const fail = (cause?: unknown): void =>
      reject(
        cause instanceof ChatError
          ? cause
          : new ChatError('disconnected', 'The server could not be reached', { cause }),
      );
    const giveUp = (): void => fail(new Error('No answer'));
    const timer = setTimeout(giveUp, limit);
    signal?.addEventListener('abort', giveUp);
    work.then(resolve, fail).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
    });
  });
}

/**
 * The answer to a request, once its headers are there. Rejects with a `ChatError` when there is
 * none in time, or an error.
 */
export async function request(
  url: string,
  { signal, headers: own, idempotencyKey, ...init }: Init,
  { headers, fetch = globalThis.fetch }: ChatRequestOptions,
): Promise<Response> {
  const line = new AbortController();
  const ask = async (): Promise<Response> => {
    const all = await headersFrom(headers);
    if (idempotencyKey && !all.has('Idempotency-Key')) all.set('Idempotency-Key', idempotencyKey);
    for (const [name, value] of Object.entries(own ?? {})) all.set(name, value);
    line.signal.throwIfAborted();
    return fetch(url, { ...init, headers: all, signal: line.signal });
  };
  let response: Response;
  try {
    const limit = ANSWER_LIMIT + (init.body?.length ?? 0) / SLOWEST_UPLOAD;
    response = await inTime(ask(), limit, signal);
  } catch (error) {
    line.abort();
    throw error;
  }
  const { status } = response;
  if (response.ok || status === 304) return response;
  const body = parseJson(await textOf(response, signal).catch(() => ''));
  const said = (body as { error?: unknown } | null | undefined)?.error;
  const code = typeof said === 'string' ? said : undefined;
  const error = new ChatError(
    isTemporary(status) ? 'disconnected' : 'refused',
    `The server answered ${status}${code === undefined ? '' : ` (${code})`}`,
    { status, code },
  );
  const pause = pauseOf(response);
  if (pause) pauses.set(error, pause);
  throw error;
}

async function headersFrom(headers: ChatRequestOptions['headers']): Promise<Headers> {
  try {
    return new Headers(typeof headers === 'function' ? await headers() : headers);
  } catch (cause) {
    throw new ChatError('refused', `Your "headers" failed: ${cause}`, { cause });
  }
}

/** How long to wait, as the server says: in seconds, or as a date. */
function pauseOf({ headers }: Response): number | undefined {
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  const millis = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
  return millis > 0 ? millis : undefined;
}

/** The text of an answer as it comes. Throws a `ChatError` when it breaks off, or for `silence`. */
export async function* piecesOf(
  response: Response,
  silence: number,
  signal?: AbortSignal,
): AsyncGenerator<string, void, void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  try {
    while (!signal?.aborted) {
      const { done, value } = await inTime(reader.read(), silence, signal);
      if (done) return;
      yield decoder.decode(value, { stream: true });
    }
  } finally {
    // Nobody waits for it: a line that is dead does not say goodbye.
    reader.cancel().catch(() => {});
  }
}

export async function textOf(response: Response, signal?: AbortSignal): Promise<string> {
  let text = '';
  for await (const piece of piecesOf(response, ANSWER_LIMIT, signal)) text += piece;
  return text;
}

/** `randomUUID` is not there on a page without https, such as a phone that looks at your laptop. */
export const newId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

/** What `text` says as JSON; `undefined` when it is none. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
