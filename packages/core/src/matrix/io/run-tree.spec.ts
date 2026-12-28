import { describe, expect, test } from 'vitest';
import type { Envelope } from '../agent-network/event-plane.js';
import { RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import { isEndOf, readReplay } from './run-tree.js';

const event = (runId: string, eventId: string | undefined, name = 'x', payload: unknown = {}) => ({
  name,
  meta: { runId, contextId: `context of ${runId}`, ...(eventId !== undefined && { eventId }) },
  payload,
});
const begins = (runId: string, eventId: string, child: string) =>
  event(runId, eventId, RunLifecycleEvent.childStarted, {
    runId: child,
    contextId: `context of ${child}`,
  });
const saysOver = (runId: string, eventId: string, child: string) =>
  event(runId, eventId, RunLifecycleEvent.childEnded, { runId: child });

describe('readReplay', () => {
  const runs: Record<string, Envelope[]> = {
    r: [
      event('r', 'r1'),
      begins('r', 'r2', 'over'),
      begins('r', 'r3', 'open'),
      saysOver('r', 'r4', 'over'),
      event('r', 'r5'),
      begins('r', 'r6', 'later'),
      saysOver('r', 'r7', 'open'),
    ],
    over: [event('over', 'v1')],
    open: [event('open', 'o1'), begins('open', 'o2', 'nested'), event('open', 'o3')],
    nested: [event('nested', 'n1')],
    // A store that keeps an event twice, and one without an id.
    later: [event('later', 'l1'), event('later', undefined), event('later', 'l1')],
  };
  const read = async (position: string, children: boolean) => {
    const asked: string[] = [];
    const replay = await readReplay({
      readRun: async ({ runId, contextId }) => {
        expect(contextId).toBe(`context of ${runId}`);
        asked.push(runId);
        return runs[runId] ?? [];
      },
      run: { runId: 'r', contextId: 'context of r' },
      position,
      children,
    });
    return replay && { ids: replay.events.map(({ meta }) => meta.eventId), asked, ...replay };
  };

  test('gives what the run stored after the position', async () => {
    const replay = await read('r4', false);
    expect(replay?.ids).toEqual(['r5', 'r6', 'r7']);
    expect(replay?.position).toBe(runs.r?.[3]);
    // Those up to the position too: one of them may only now be told of.
    expect([...(replay?.seen ?? [])].sort()).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']);
    expect(replay?.asked).toEqual(['r']);
  });

  test('with children: first those going on, whole, and those begun later where they began', async () => {
    const replay = await read('r4', true);
    expect(replay?.ids).toEqual(['o1', 'o2', 'n1', 'o3', 'r5', 'r6', 'l1', undefined, 'r7']);
    expect(replay?.asked).toEqual(['r', 'open', 'nested', 'later']);
    expect(replay?.ids.every((id) => id === undefined || replay.seen.has(id))).toBe(true);
  });

  test('leaves out a detached run, which is no part of it', async () => {
    const [first, ...rest] = runs.r as [Envelope, ...Envelope[]];
    const detached = begins('r', 'r1b', 'detached');
    const payload = { ...(detached.payload as object), detached: true };
    const asked: string[] = [];
    const replay = await readReplay({
      readRun: async ({ runId }) => {
        asked.push(runId);
        return runId === 'r' ? [first, { ...detached, payload }, ...rest] : (runs[runId] ?? []);
      },
      run: { runId: 'r', contextId: 'context of r' },
      position: 'r1',
      children: true,
    });
    expect(asked).not.toContain('detached');
    // That it has begun is told like anything else.
    expect(replay?.events[0]?.meta.eventId).toBe('r1b');
    expect(asked).toEqual(['r', 'over', 'open', 'nested', 'later']);
  });

  test('of a position the run does not have is none', async () => {
    expect(await read('o1', true)).toBeUndefined();
  });
});

test('isEndOf tells the end of a run from that of one begun in it', () => {
  const end = event('r', '1', RunLifecycleEvent.failed);
  expect(isEndOf('r', end)).toBe(true);
  expect(isEndOf('child', end)).toBe(false);
  expect(isEndOf('r', event('r', '2', RunLifecycleEvent.childEnded))).toBe(false);
});
