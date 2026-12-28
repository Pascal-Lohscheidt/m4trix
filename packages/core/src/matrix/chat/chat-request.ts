import { ChatError } from './chat-error.js';

// This file goes into browser bundles.

/** How a page asks the server. */
export type ChatRequestOptions = {
  /**
   * Headers of every request, such as a token. A function is asked before each one, reconnects
   * included, so it can give a new token when the old one has expired.
   */
  readonly headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  /** Called in place of the global `fetch`, e.g. to send cookies to another origin. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

/** Answers of a proxy, or of a server that is starting or has too much to do: worth another try. */
const TEMPORARY = [408, 429, 502, 503, 504];

/** How often to try again before giving up: for about 40 seconds. */
export const TRIES = 10;

/** Waits before try `count` (from 1): longer each time, and not at the same time as other pages. */
export function pause(count: number, signal?: AbortSignal): Promise<void> {
  const longest = Math.min(10_000, 250 * 2 ** (count - 1));
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, longest * (0.5 + Math.random() / 2));
    signal?.addEventListener('abort', end);
  });
}

/** The answer to a request. Rejects with a `ChatError` when there is none, or an error. */
export async function request(
  url: string,
  init: Omit<RequestInit, 'headers'> & { readonly headers?: Record<string, string> },
  { headers, fetch = globalThis.fetch }: ChatRequestOptions,
): Promise<Response> {
  let response: Response;
  try {
    const all = new Headers(typeof headers === 'function' ? await headers() : headers);
    for (const [name, value] of Object.entries(init.headers ?? {})) all.set(name, value);
    response = await fetch(url, { ...init, headers: all });
  } catch (cause) {
    throw new ChatError('disconnected', 'The server could not be reached', { cause });
  }
  if (response.ok) return response;
  const { status } = response;
  const body = parseJson(await response.text().catch(() => ''));
  const said = (body as { error?: unknown } | null | undefined)?.error;
  const code = typeof said === 'string' ? said : undefined;
  throw new ChatError(
    TEMPORARY.includes(status) ? 'disconnected' : 'refused',
    `The server answered ${status}${code === undefined ? '' : ` (${code})`}`,
    { status, code },
  );
}

/** What `text` says as JSON; `undefined` when it is none. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
