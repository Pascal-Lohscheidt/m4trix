import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import { type LogRead, tick } from './conversation-reads.js';
import type { Envelope } from './envelope.js';
import { createEventPlane, type EventPlane } from './event-plane.js';
import { type FollowedLog, followLog, nothingHeld } from './followed-log.js';
import type { RunningRun } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/**
 * That a run waits is told by its process, that it does not any more by the store: another process
 * may have begun it. Which of the two is first is chance. What else a followed log does is in
 * `follow-conversation.integration.spec.ts`.
 */

const contextId = 'chat';
const start: StoredEvent = {
  name: 'say',
  meta: { runId: 'taker', contextId, eventId: 'e1' },
  payload: {},
};
const waits: Envelope = {
  name: 'm4trix:run.queued',
  meta: { runId: 'r', contextId, eventId: 'q1', causationId: 'e1' },
  payload: { position: 0 },
};

let plane: EventPlane;
beforeEach(() => {
  plane = Effect.runSync(createEventPlane({ network: AgentNetwork.setup(() => {}) }));
});
afterEach(() => Effect.runPromise(plane.shutdown));

/** A log whose store has nothing yet, and the run `r`, which waits. */
async function setUp() {
  const stored: StoredEvent[] = [];
  let tell: (envelope: Envelope) => void = () => {};
  const read = vi.fn(
    async (last: string | undefined): Promise<LogRead> => ({
      events: stored.slice(stored.findIndex(({ meta }) => meta.eventId === last) + 1),
      isAll: true,
      asOf: tick(),
    }),
  );
  const log: FollowedLog = followLog({
    ...{ readOn: read, isOfOneRun: false, fromNow: false, held: nothingHeld() },
    ...{ onTold: () => {}, onChange: () => {}, onFailure: () => {} },
  });
  const run = {
    writing: () => undefined,
    neverBegan: () => false,
    listen: (listener: typeof tell) => {
      tell = listener;
      return () => {};
    },
  };
  log.hear({ plane, run, meta: { runId: 'r', contextId } } as unknown as RunningRun);
  log.peek();
  await vi.waitFor(() => expect(log.isBehind()).toBe(false));
  return {
    log,
    tell: (envelope: Envelope) => tell(envelope),
    /** Another process stores the event that the run waits with. */
    begin: async () => {
      stored.push(start);
      log.reread();
      const reads = read.mock.calls.length;
      log.peek();
      await vi.waitFor(() => expect(read.mock.results.length).toBe(reads + 1));
      await read.mock.results.at(-1)?.value;
    },
  };
}

/** The names of all that is there to be taken. */
const takeAll = (log: FollowedLog): string[] => {
  const all: string[] = [];
  for (let event = log.peek(); event; event = log.peek()) {
    all.push(event.name);
    log.take();
  }
  return all;
};

describe('a run that waits, and is begun by another process', () => {
  it('waits before it begins, when that was told first', async () => {
    const { log, tell, begin } = await setUp();
    tell(waits);
    expect(takeAll(log)).toEqual(['m4trix:run.queued']);
    await begin();
    expect(takeAll(log)).toEqual(['say']);
  });

  it('waits before it begins, when both were there before they were taken', async () => {
    const { log, tell, begin } = await setUp();
    await begin();
    tell(waits);
    expect(takeAll(log)).toEqual(['m4trix:run.queued', 'say']);
  });

  it('does not wait any more once it was seen to begin', async () => {
    const { log, tell, begin } = await setUp();
    tell(waits);
    await begin();
    expect(takeAll(log)).toEqual(['m4trix:run.queued', 'say']);
    // It moves up in the line of its process, which has not looked into the store yet.
    tell({ ...waits, meta: { ...waits.meta, eventId: 'q2' } });
    expect(takeAll(log)).toEqual([]);
  });
});
