import { describe, expect, test } from 'vitest';
import {
  createForest,
  drawPlan,
  expectWhole,
  type Plan,
  plant,
  type Server,
  summaryOf,
  usageOf,
} from './crash-trees.spec-helper.js';
import { useFakeProcesses } from './processes.spec-helper.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { type DieAt, SECOND, wait } from './recovery.spec-helper.js';

/**
 * The log after a crash is one that a run without a crash could have written: that is what these
 * trees of runs are for (see `expectWhole`). Their processes die at any call of the store, right
 * before or right after it, one after the other or two at once. Some come back when others have taken
 * their runs over, and go on with what they were doing.
 */

useFakeProcesses();

/** What a tree comes to when nobody dies. */
async function growWhole(plan: Plan, slowness: number) {
  const forest = createForest(randomFrom(slowness));
  plant(await forest.start(), plan);
  await forest.over();
  await expectWhole(forest, plan);
  return { summary: summaryOf(forest.stored), usage: usageOf(forest.stored) };
}

/** The same with processes that die. */
async function growWithCrashes(plan: Plan, random: Random) {
  const forest = createForest(random);
  let crashes = 1 + random.upTo(random.oneOf([5, 15]));
  /** How many calls of the store a process may live to see. */
  const life = random.oneOf([10, 60]);
  const mortal = (): DieAt => {
    let left = 1 + random.upTo(life);
    return () => (--left === 0 ? random.oneOf(['before', 'after']) : undefined);
  };
  const servers: Server[] = [];
  const add = async (): Promise<Server> => {
    const server = await forest.start(crashes-- > 0 ? { dieAt: mortal() } : {});
    servers.push(server);
    return server;
  };
  plant(await add(), plan);
  await forest.over(async () => {
    const alive = servers.filter((server) => !server.isDead());
    for (const server of servers) if (server.isDead() && random.chance(0.02)) server.resume();
    if (alive.length === 0 ? random.chance(0.3) : alive.length < 2 && random.chance(0.02)) {
      const server = await add();
      // The first one was gone before the store had heard of the run.
      if (forest.stored.length === 0) plant(server, plan);
    }
  });
  // Who comes back only now may still have to tell the end of a detached run, and nothing else: what
  // else it said would be too much below.
  for (const server of servers) server.resume();
  await wait(15 * SECOND);
  const inTheEnd = forest.stored.length;
  await wait(60 * SECOND);
  expect(forest.stored).toHaveLength(inTheEnd);
  return forest;
}

const from = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i);

describe('a tree of runs', () => {
  test.each(from(1, 10))('is the same every time without a crash (seed %i)', async (seed) => {
    const plan = drawPlan(randomFrom(seed));
    expect(await growWhole(plan, 1)).toEqual(await growWhole(plan, 2));
  });

  test.each(from(1, 40))('is the same with crashes (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const plan = drawPlan(random);
    const forest = await growWithCrashes(plan, random);
    await expectWhole(forest, plan);
    const whole = await growWhole(plan, 1);
    expect(summaryOf(forest.stored)).toEqual(whole.summary);
    // Never twice. An agent that was cut off right after its answer has not told what that took.
    for (const [id, tokens] of Object.entries(usageOf(forest.stored))) {
      expect(tokens, id).toBeLessThanOrEqual(whole.usage[id] as number);
    }
  });
});
