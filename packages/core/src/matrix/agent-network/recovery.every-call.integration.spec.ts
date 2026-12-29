import { describe, expect, it } from 'vitest';
import {
  createForest,
  expectWhole,
  type Plan,
  type PlanStep,
  plant,
  summaryOf,
  usageOf,
} from './crash-trees.spec-helper.js';
import { soon, useFakeProcesses } from './processes.spec-helper.js';
import { randomFrom } from './random.spec-helper.js';
import { type DieAt, SECOND, wait, waitUntil } from './recovery.spec-helper.js';

/**
 * One tree of runs in which agents do all that they can do, and whose process dies at each call of
 * the store in turn, right before it and right after it.
 */

useFakeProcesses();

const step = (id: string, what: 'emit' | 'once' | 'ask' | 'tool', isNamed = false): PlanStep => ({
  ...{ id, do: what, pause: 0, fails: false, isNamed },
});
const plan = (id: string, end: Plan['end'], steps: PlanStep[], isParallel = false): Plan => ({
  ...{ id, end, steps, isParallel, usage: 1 },
});
const tell = (id: string, what: 'read' | 'late'): PlanStep => ({ id, do: what, pause: 0 });
const begin = (id: string, what: 'run' | 'start' | 'detach', begun: Plan): PlanStep => ({
  ...{ id, do: what, pause: 0, plan: begun },
});
/** One that does one thing after the other, one that does all at once, and one that is told things. */
const plans = [
  plan('root', 'rest', [
    step('root.0', 'once'),
    begin('root.1', 'run', plan('asker', 'answer', [step('asker.0', 'ask')])),
    begin('root.2', 'detach', plan('aside', 'rest', [step('aside.0', 'emit')])),
    step('root.3', 'tool'),
  ]),
  plan(
    'root',
    'answer',
    [
      step('root.0', 'tool', true),
      step('root.1', 'tool'),
      begin('root.2', 'start', plan('failing', 'throw', [step('failing.0', 'once')])),
      begin('root.3', 'run', plan('asker', 'answer', [step('asker.0', 'ask')])),
    ],
    true,
  ),
  plan('root', 'rest', [
    tell('root.0', 'read'),
    step('root.1', 'once'),
    tell('root.2', 'late'),
    tell('root.3', 'read'),
  ]),
];

const isWork = (name: string): boolean => name !== 'runs.claim' && name !== 'runs.heartbeat';

describe('a tree of runs whose process dies at a call of the store', () => {
  it.each([
    ['step by step', 'stays away', 0],
    ['step by step', 'comes back when another one is at work', 0],
    ['all at once', 'stays away', 1],
    ['all at once', 'comes back when another one is at work', 1],
    ['with an inbox', 'stays away', 2],
    ['with an inbox', 'comes back when another one is at work', 2],
  ])(
    'is the same at whichever call that was (%s, and it %s)',
    async (_, then, index) => {
      const grown = plans[index] as Plan;
      const seen: string[] = [];
      const whole = createForest(randomFrom(1));
      const dieAt: DieAt = ({ name, event = '' }) => {
        if (isWork(name)) seen.push(`${name} ${event}`);
        return undefined;
      };
      plant(await whole.start({ dieAt }), grown);
      await whole.over();
      await expectWhole(whole, grown);

      for (const [n, call] of seen.entries()) {
        for (const when of ['before', 'after'] as const) {
          const where = `${when} ${n}: ${call}`;
          const forest = createForest(randomFrom(1));
          let left = n + 1;
          const first = await forest.start({
            dieAt: ({ name }) => (isWork(name) && --left === 0 ? when : undefined),
          });
          plant(first, grown);
          await waitUntil(() => expect(first.isDead(), where).toBe(true));
          const next = await forest.start();
          if (forest.stored.length === 0) plant(next, grown);
          await wait(SECOND);
          if (then !== 'stays away') first.resume();
          await forest.over();
          await wait(15 * SECOND);
          await expectWhole(forest, grown);
          expect(summaryOf(forest.stored), where).toEqual(summaryOf(whole.stored));
          for (const [id, tokens] of Object.entries(usageOf(forest.stored))) {
            expect(tokens, `${id} ${where}`).toBeLessThanOrEqual(
              usageOf(whole.stored)[id] as number,
            );
          }
          // One that is dead would wait for the store.
          first.resume();
          await soon(Promise.all([first, next].map(({ app }) => app.stop())));
        }
      }
      const names = seen.map((call) => call.split(' ')[0]);
      expect(names).toEqual(
        expect.arrayContaining(['runs.open', 'append', 'runs.note', 'runs.close']),
      );
    },
    120_000,
  );
});
