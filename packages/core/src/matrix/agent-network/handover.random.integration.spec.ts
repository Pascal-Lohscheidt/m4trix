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
import { soon, useFakeProcesses } from './processes.spec-helper.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { type DieAt, SECOND, wait } from './recovery.spec-helper.js';

/**
 * The same trees of runs as in `recovery.random.integration.spec.ts`, whose processes are stopped at
 * any moment: `app.stop()`, with some time to drain or none. The log says nothing of that but
 * `m4trix:run.recovered`, and nobody does anything twice.
 */

useFakeProcesses();

async function growWhole(plan: Plan) {
  const forest = createForest(randomFrom(1));
  const server = await forest.start();
  plant(server, plan);
  await forest.over();
  const { stored } = forest;
  return { summary: summaryOf(stored), usage: usageOf(stored), failures: failuresOf([server]) };
}

/** What these have logged as failures. */
const failuresOf = (servers: readonly Server[]): string[] =>
  servers.flatMap(({ error }) => error.mock.calls.map(([, cause]) => String(cause))).sort();

type Stopping = { readonly server: Server; isStopped: boolean };

/** Grows a tree while one server after the other is stopped, and some die if `areMortal`. */
async function growWithDeploys(
  plan: Plan,
  random: Random,
  { areMortal = false, isSlow = false } = {},
) {
  const forest = createForest(random, { isSlow });
  let deploys = 1 + random.upTo(random.oneOf([3, 10]));
  const servers: Stopping[] = [];
  const mortal = (): DieAt => {
    let left = 1 + random.upTo(60);
    return () => (--left === 0 ? random.oneOf(['before', 'after']) : undefined);
  };
  const add = async (): Promise<Server> => {
    const isMortal = areMortal && deploys > 0 && random.chance(0.4);
    const server = await forest.start(isMortal ? { dieAt: mortal() } : {});
    servers.push({ server, isStopped: false });
    return server;
  };
  const stops: Array<Promise<void>> = [];
  const stop = (stopping: Stopping): void => {
    stopping.isStopped = true;
    deploys--;
    const drain = random.oneOf([0, 0, 30, 200]);
    stops.push(stopping.server.app.stop({ drain }));
  };
  plant(await add(), plan);
  await forest.over(async () => {
    for (const { server } of servers) if (server.isDead() && random.chance(0.02)) server.resume();
    const alive = servers.filter(({ server, isStopped }) => !isStopped && !server.isDead());
    const [oldest] = alive;
    if (alive.length < 2 && random.chance(alive.length === 0 ? 0.3 : 0.1)) {
      const server = await add();
      // The first one was gone before the store had heard of the run.
      if (forest.stored.length === 0) plant(server, plan);
    }
    if (oldest && deploys > 0 && random.chance(0.5)) stop(oldest);
  });
  await soon(Promise.all(stops));
  for (const { server } of servers) server.resume();
  await wait(15 * SECOND);
  const inTheEnd = forest.stored.length;
  await wait(60 * SECOND);
  expect(forest.stored).toHaveLength(inTheEnd);
  return { forest, servers: servers.map(({ server }) => server) };
}

const from = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i);

describe('a tree of runs', () => {
  // The last three have found something once.
  test.each([
    ...from(1, 40),
    1239,
    2276,
    2293,
  ])('is the same with deploys (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const plan = drawPlan(random);
    const { forest, servers } = await growWithDeploys(plan, random);
    await expectWhole(forest, plan);
    const whole = await growWhole(plan);
    expect(summaryOf(forest.stored)).toEqual(whole.summary);
    // Not a token is lost, and none is counted twice.
    expect(usageOf(forest.stored)).toEqual(whole.usage);
    // Unlike after a crash, a step comes to its end, and is known to the next process.
    for (const [id, { results }] of forest.deeds.once) expect(results, id).toHaveLength(1);
    // Who sees a run fail logs that, and nobody else says that something went wrong.
    expect(failuresOf(servers)).toEqual(whole.failures);
  });

  // A run that is ready goes on elsewhere while its process still waits for such a step in another.
  test.each(from(201, 30))('is the same with deploys and slow steps (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const plan = drawPlan(random);
    const { forest, servers } = await growWithDeploys(plan, random, { isSlow: true });
    await expectWhole(forest, plan);
    const whole = await growWhole(plan);
    expect(summaryOf(forest.stored)).toEqual(whole.summary);
    expect(usageOf(forest.stored)).toEqual(whole.usage);
    for (const [id, { results }] of forest.deeds.once) expect(results, id).toHaveLength(1);
    expect(failuresOf(servers)).toEqual(whole.failures);
  });

  test.each(from(101, 30))('is the same with deploys and crashes (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const plan = drawPlan(random);
    const { forest } = await growWithDeploys(plan, random, { areMortal: true });
    await expectWhole(forest, plan);
    const whole = await growWhole(plan);
    expect(summaryOf(forest.stored)).toEqual(whole.summary);
    for (const [id, tokens] of Object.entries(usageOf(forest.stored))) {
      expect(tokens, id).toBeLessThanOrEqual(whole.usage[id] as number);
    }
  });
});
