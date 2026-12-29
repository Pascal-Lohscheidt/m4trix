import { Deferred, Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { closeLastWords, openLastWords } from './last-words.js';
import { createDoor } from './processes.spec-helper.js';
import type { RunRecord } from './run-records.js';
import { isSureOf } from './sure-of-run.js';

const runWith = (isHeld?: () => true | Promise<boolean>, status?: string) => {
  const run = {
    ended: Deferred.makeUnsafe<void>(),
    concluded: Deferred.makeUnsafe<void>(),
    ...(isHeld && { place: { isHeld } }),
    ...(status && { outcome: { status } }),
  } as unknown as RunRecord;
  openLastWords(run);
  return run;
};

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
    const run = runWith(async () => true, 'cancelled');
    Effect.runSync(Deferred.succeed(run.ended, undefined as never));
    expect(await isSureOf(run)).toBe(true);
  });

  it('is not when the run is over and takes no more of them', () => {
    expect(isSureOf(runWith(undefined, 'completed'))).toBe(false);
    const run = runWith(undefined, 'cancelled');
    expect(isSureOf(run)).toBe(true);
    closeLastWords(run);
    expect(isSureOf(run)).toBe(false);
  });

  it('is not when the time for them is up before the store has answered', async () => {
    const store = createDoor();
    const run = runWith(() => store.opened.then(() => true), 'cancelled');
    const isSure = isSureOf(run);
    closeLastWords(run);
    store.open();
    expect(await isSure).toBe(false);
  });
});

describe('isSureOf, for a run that is handed over', () => {
  const leave = (run: RunRecord): void => {
    Object.assign(run, { outcome: { status: 'cancelled' }, isHandedOver: true });
    openLastWords(run);
    Effect.runSync(Deferred.succeed(run.ended, undefined as never));
  };

  it('is not, although its agents may still be at work', () => {
    const run = runWith(() => true);
    leave(run);
    expect(isSureOf(run)).toBe(false);
  });

  it('is not when that happens before the store has answered', async () => {
    const store = createDoor();
    const run = runWith(() => store.opened.then(() => true));
    const isSure = isSureOf(run);
    leave(run);
    store.open();
    expect(await isSure).toBe(false);
  });
});
