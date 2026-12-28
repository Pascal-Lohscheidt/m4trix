import type * as Duration from 'effect/Duration';
import type { Envelope, RunMeta } from '../../agent-network/event-plane.js';
import { parseSseEventId } from '../../agent-network/event-position.js';
import { isRunEndEnvelope, streamFailedEnvelope } from '../../agent-network/run-lifecycle.js';
import { toMillis } from '../../duration.js';
import type { NetworkLogger } from '../../logger.js';
import { tellClient } from '../client-errors.js';
import { formatSSE, SSE_HEARTBEAT } from '../protocols/sse.js';
import type { ExposedStream } from '../types.js';

/**
 * Default interval of the SSE heartbeat comment (`: ping`). Below what the servers and proxies in
 * between wait for: Bun closes a response that is silent for 10 seconds.
 */
export const DEFAULT_SSE_HEARTBEAT = '8 seconds';

/** @internal The response headers of a stream. */
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  // Tells nginx (and proxies that follow it) not to buffer the stream.
  'X-Accel-Buffering': 'no',
} as const;

/**
 * The first bytes of a stream, so that nobody waits for them: one that goes on with a run may have
 * no event to send for minutes.
 */
const SSE_OPEN = ': open\n\n';

/** The heartbeat interval in milliseconds; `undefined` when disabled (`Infinity`). */
export function heartbeatMillis(
  heartbeat: Duration.Input = DEFAULT_SSE_HEARTBEAT,
): number | undefined {
  const millis = toMillis(heartbeat);
  if (millis === Number.POSITIVE_INFINITY) return undefined;
  if (!(millis > 0)) {
    throw new Error(
      `SSE heartbeat must be a positive duration or Infinity, got ${String(heartbeat)}`,
    );
  }
  return millis;
}

/**
 * @internal Writes `stream` as SSE through `write` (which resolves once the transport took the
 * chunk: back-pressure): a comment and its start id first, then each event with its id, and a
 * heartbeat comment every `heartbeatMs` while no write is pending. Never throws: a failure while
 * streaming is logged and, unless the client is gone or the run already ended, the stream of a run
 * ends with a client-safe `m4trix:run.failed` (kind `stream-error`).
 */
export async function pipeSSE(
  stream: ExposedStream,
  write: (text: string) => Promise<void>,
  options: {
    readonly heartbeatMs: number | undefined;
    readonly logger: Required<Pick<NetworkLogger, 'warn' | 'error'>>;
    readonly signal?: AbortSignal;
    /**
     * The run the stream is about, for the failure event: until its `startId` or an event says which
     * that is.
     */
    readonly meta: { readonly runId?: string; readonly contextId?: string };
  },
): Promise<void> {
  const { heartbeatMs, logger, signal } = options;
  const { runId = '', contextId = '' } = parseSseEventId(stream.startId ?? '') ?? options.meta;
  let meta: RunMeta = { runId, contextId };
  let ended = false;
  let pending = 0;
  const send = async (text: string): Promise<void> => {
    pending++;
    try {
      await write(text);
    } finally {
      pending--;
    }
  };
  const heartbeat =
    heartbeatMs === undefined
      ? undefined
      : setInterval(() => {
          // Only on an idle connection: a pending write already shows the stream is alive.
          if (pending === 0) send(SSE_HEARTBEAT).catch(() => {});
        }, heartbeatMs);
  try {
    const { startId } = stream;
    const position = startId === undefined ? '' : `id: ${startId.replace(/[\r\n\0]/g, ' ')}\n\n`;
    await send(SSE_OPEN + position);
    for await (const envelope of stream as AsyncIterable<Envelope>) {
      if (signal?.aborted) break;
      // Of its own run, not of one begun in it.
      const isOwn = stream.runId === undefined || envelope.meta.runId === stream.runId;
      if (isOwn) meta = envelope.meta;
      await send(formatSSE(envelope, { id: stream.idOf?.(envelope), logger }));
      if (isOwn && isRunEndEnvelope(envelope)) ended = true;
    }
  } catch (error) {
    // A client that went away is not a server failure.
    if (signal?.aborted) return;
    logger.error('[m4trix] SSE stream failed after the response started:', error);
    // On that of a conversation no run has failed: its client comes back, and misses nothing.
    if (!ended && stream.contextId === undefined) {
      const { errorMessage } = stream;
      const failed = tellClient(streamFailedEnvelope(meta), { errorMessage });
      await send(formatSSE(failed, { logger })).catch(() => {});
    }
  } finally {
    if (heartbeat !== undefined) clearInterval(heartbeat);
  }
}
