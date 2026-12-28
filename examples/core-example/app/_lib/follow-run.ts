import type { ChatEventLike } from '@m4trix/core/chat';

/** How many times in a row to connect again, and how long to wait before each. */
const ATTEMPTS = 5;
const PAUSE = 1000;

export type FollowRunOptions = {
  /** The event that starts the run. */
  start?: { name: string; payload: unknown };
  /** Goes on after this event of a run that has started. */
  lastEventId?: string;
  /** Stops following. The run itself goes on. */
  signal: AbortSignal;
};

/**
 * Starts a run, or goes on following one, and yields its events up to the one that ends it. After
 * a lost connection it asks for what comes after the last event it got (`Last-Event-ID`).
 */
export async function* followRun(url: string, { start, lastEventId, signal }: FollowRunOptions) {
  for (let failures = 1; ; failures++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(lastEventId && { 'last-event-id': lastEventId }),
        },
        body: JSON.stringify(start),
        signal,
      });
      if (!response.ok) throw new RefusedError(`The server answered with ${response.status}`);
      for await (const { id, event } of readEvents(response)) {
        failures = 0;
        lastEventId = id ?? lastEventId;
        if (!event) continue;
        yield { event, lastEventId };
        if (isRunEnd(event)) return;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof RefusedError) throw error;
    }
    // Without an id nobody knows whether the run has started, and asking again might start another.
    if (!lastEventId || failures > ATTEMPTS)
      throw new Error('The connection to the server is lost');
    await new Promise((resolve) => setTimeout(resolve, PAUSE));
  }
}

/** Whether it is `m4trix:run.completed`, `failed` or `cancelled`: the last event of every run. */
export const isRunEnd = (event: ChatEventLike) => event.name.startsWith('m4trix:run.');

class RefusedError extends Error {}

/** The events of an SSE response, and the ids to go on from. */
async function* readEvents(response: Response) {
  if (!response.body) return;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    const frames = (received + value).split('\n\n');
    received = frames.pop() ?? '';
    for (const frame of frames) {
      const field = (name: string) =>
        frame
          .split('\n')
          .find((line) => line.startsWith(`${name}: `))
          ?.slice(name.length + 2);
      const data = field('data');
      yield { id: field('id'), event: data ? (JSON.parse(data) as ChatEventLike) : undefined };
    }
  }
}
