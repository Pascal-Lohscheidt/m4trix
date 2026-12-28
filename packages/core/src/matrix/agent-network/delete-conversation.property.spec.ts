import { describe, expect, it, vi } from 'vitest';
import { createWorkshop, order } from './detached-runs.spec-helper.js';
import {
  key,
  MINUTE,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from './processes.spec-helper.js';
import { randomFrom } from './random.spec-helper.js';
import type { RunHandle } from './run-options.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { say } from './when-busy.spec-helper.js';

/**
 * A conversation that is deleted at any moment, with turns, messages that wait or steer, tasks and
 * reports in it, and a store that is slow. Whatever goes on, nothing of it is there afterwards, and
 * everybody who follows a run is told that it is over.
 */

useFakeProcesses();

const { contextId } = key;
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

describe('a conversation with much going on', () => {
  it.each(
    Array.from({ length: 60 }, (_, i) => i + 1),
  )('is gone once it is deleted, seed %i', async (seed) => {
    const random = randomFrom(seed);
    const shared = sharedStore({ durable: random.chance(0.7) });
    const store = connectionTo(shared.store, async (_, goOn) => {
      await sleep(random.upTo(30));
      const answer = await goOn();
      await sleep(random.upTo(30));
      return answer;
    });
    const shop = await createWorkshop({
      setup: { store, name: 'support' },
      how: random.chance(0.3) ? { contextId: 'yard' } : {},
    });
    stopAfterwards(shop.app);
    const { app, doors, release } = shop;

    const runs: Array<Promise<RunHandle>> = [];
    for (let nr = 0; nr < 6; nr++) {
      const whenBusy = random.oneOf(['queue', 'queue', 'steer', 'steer', 'interrupt'] as const);
      const event = random.chance(0.5) ? order(`${nr}`) : say(`${nr}`);
      runs.push(app.start(event, { contextId, whenBusy }));
      void sleep(random.upTo(600)).then(() => {
        doors.open(`${nr}`);
        release(`${nr}`);
      });
      await vi.advanceTimersByTimeAsync(random.upTo(120));
    }
    await vi.advanceTimersByTimeAsync(random.upTo(300));
    await soon(app.deleteConversation({ contextId }));
    expect(await shared.stored()).toEqual([]);

    const ends = await soon(Promise.all(runs.map(async (run) => (await run).outcome())));
    for (const { status } of ends) expect(status).toMatch(/completed|cancelled/);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await shared.stored()).toEqual([]);
    expect(shop.warned).not.toHaveBeenCalled();
    expect(shop.failed).not.toHaveBeenCalled();
    await soon(shop.expectAllOver());
  });
});
