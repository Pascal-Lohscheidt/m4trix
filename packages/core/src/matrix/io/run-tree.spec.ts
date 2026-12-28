import { describe, expect, test } from 'vitest';
import type { Envelope } from '../agent-network/event-plane.js';
import { RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import { createTreeFilter, isEndOf, readReplay } from './run-tree.js';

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

describe('createTreeFilter', () => {
  test('knows a run, and those begun in it once it said so', () => {
    const isOfTree = createTreeFilter('r');
    expect(isOfTree(event('other', '1'))).toBe(false);
    expect(isOfTree(begins('other', '2', 'of-other'))).toBe(false);
    expect(isOfTree(event('of-other', '3'))).toBe(false);
    expect(isOfTree(event('r', '4'))).toBe(true);
    expect(isOfTree(begins('r', '5', 'child'))).toBe(true);
    expect(isOfTree(begins('child', '6', 'grandchild'))).toBe(true);
    expect(isOfTree(event('grandchild', '7'))).toBe(true);
  });
});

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
    expect(replay?.asked).toEqual(['r']);
  });

  test('with children: first those going on, whole, and those begun later where they began', async () => {
    const replay = await read('r4', true);
    expect(replay?.ids).toEqual(['o1', 'o2', 'n1', 'o3', 'r5', 'r6', 'l1', undefined, 'r7']);
    expect(replay?.asked).toEqual(['r', 'open', 'nested', 'later']);
    expect([...(replay?.seen ?? [])]).toEqual(replay?.ids.filter((id) => id !== undefined));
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
