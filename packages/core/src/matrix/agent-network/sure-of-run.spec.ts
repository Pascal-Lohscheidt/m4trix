import { Deferred, Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { RunRecord } from './run-records.js';
import { isSureOf } from './sure-of-run.js';

const runWith = (isHeld?: () => true | Promise<boolean>, outcome?: object) =>
  ({
    ended: Deferred.makeUnsafe<void>(),
    ...(isHeld && { place: { isHeld } }),
    ...(outcome && { outcome }),
  }) as unknown as RunRecord;

describe('isSureOf', () => {
  it('is certain of a run that no store has', () => {
    expect(isSureOf(runWith())).toBe(true);
  });

  it('knows it at once when the store has answered not long ago', () => {
    expect(isSureOf(runWith(() => true))).toBe(true);
  });

  it.each([true, false])('waits for the store, which says %s', async (answer) => {
    expect(await isSureOf(runWith(async () => answer))).toBe(answer);
  });

  it('does not wait any more when the run has come to its end', async () => {
    const run = runWith(() => new Promise(() => {}));
    const isSure = isSureOf(run);
    Effect.runSync(Deferred.succeed(run.ended, undefined as never));
    expect(await isSure).toBe(false);
  });

  it('asks also for the last words of a run that is over', async () => {
    const run = runWith(async () => true, { status: 'completed' });
    Effect.runSync(Deferred.succeed(run.ended, undefined as never));
    expect(await isSureOf(run)).toBe(true);
  });
});
