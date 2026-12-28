import type { Envelope } from '../agent-network/envelope.js';
import type { RunQueuedPayload } from '../agent-network/run-lifecycle.js';
import { names } from '../agent-network/when-busy.spec-helper.js';
import { type SseFrame, sseParser } from '../chat/sse-parser.js';
import type { FetchHandler } from './adapters/fetch-endpoint.js';

/** What a client gets of an answer of `handler`, as it comes. */
export function openPage(handler: FetchHandler, sent: Request, signal?: AbortSignal) {
  /** Aborted when the client is gone, as a server does it. */
  const gone = new AbortController();
  signal?.addEventListener('abort', () => gone.abort());
  const request = new Request(sent, { signal: gone.signal });
  const frames: SseFrame[] = [];
  let status: number | undefined;
  let leave = (): void => {};
  const done = (async () => {
    const response = await handler(request);
    status = response.status;
    if (status !== 200) return response.json();
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let isLeft = false;
    leave = () => {
      isLeft = true;
      gone.abort();
      void reader.cancel();
    };
    const [parse, decoder] = [sseParser(), new TextDecoder()];
    for (;;) {
      const { done, value } = await reader.read();
      if (done || isLeft) return undefined;
      frames.push(...parse(decoder.decode(value, { stream: true })));
    }
  })();
  const events = (): Envelope[] =>
    frames.flatMap(({ data }) => (data === undefined ? [] : [JSON.parse(data)]));
  return {
    frames,
    events,
    names: () => names(events()),
    positions: () =>
      events()
        .filter(({ name }) => name === 'm4trix:run.queued')
        .map(({ payload }) => (payload as RunQueuedPayload).position),
    lastEventId: () => frames.at(-1)?.id as string,
    status: () => status,
    /** Resolves with the body of an answer that is no stream. */
    done,
    leave: () => leave(),
  };
}
export type Page = ReturnType<typeof openPage>;
