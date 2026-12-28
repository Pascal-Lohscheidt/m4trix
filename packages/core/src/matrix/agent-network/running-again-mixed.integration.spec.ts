import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  deployment,
  SECOND,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';

/**
 * Logic that does several things at once takes its steps in another order after a crash: what it
 * waited for is there at once then. It finds what it had done all the same.
 */

useFakeProcesses();

const Item = S.Struct({ item: S.Number });
const Go = AgentNetworkEvent.of('go', S.Struct({}));
const First = AgentNetworkEvent.of('first', Item);
const FirstDone = AgentNetworkEvent.of('first-done', Item);
const Second = AgentNetworkEvent.of(
  'second',
  S.Struct({ item: S.Number, at: S.optional(S.Number) }),
);
const SecondDone = AgentNetworkEvent.of('second-done', Item);
const Progress = AgentNetworkEvent.of('progress', S.Struct({ item: S.Number, got: S.Number }));

/** How long the first step takes for an item: the last one is there first. */
const SLOW = [400, 300, 200, 100];

/** Answers `first` in its time, and `second` at once, unless it `isStuck` with that. */
const helper = (isStuck: (item: number) => boolean) => [
  Agent.of('one')
    .listensTo([First])
    .emits([FirstDone])
    .parallel(9)
    .logic(async ({ triggerEvent, emit }) => {
      const { item } = triggerEvent.payload;
      await new Promise((resolve) => setTimeout(resolve, SLOW[item]));
      emit(FirstDone.make({ item }));
    }),
  Agent.of('two')
    .listensTo([Second])
    .emits([SecondDone])
    .parallel(9)
    .logic(async ({ triggerEvent, emit }) => {
      const { item } = triggerEvent.payload;
      if (isStuck(item)) await new Promise(() => {});
      emit(SecondDone.make({ item }));
    }),
];

type How = 'ask' | 'run';
/** Two steps for each item, all of them side by side. */
const worker = (how: How) =>
  Agent.of('worker')
    .listensTo([Go])
    .emits([First, Second, Progress])
    .logic(async ({ ask, run, emit }) => {
      await Promise.all(
        SLOW.map(async (_, item) => {
          if (how === 'ask') {
            await ask(First.make({ item }), FirstDone);
            const got = await ask(Second.make({ item }), SecondDone);
            emit(Progress.make({ item, got: got.item }));
          } else {
            await run(First.make({ item }), { until: FirstDone });
            const got = await run(Second.make({ item }), { until: SecondDone });
            emit(Progress.make({ item, got: got.item }));
          }
        }),
      );
    });

const payloads = async (servers: Deployment, of: string): Promise<unknown[]> =>
  (await servers.events()).filter(({ name }) => name === of).map(({ payload }) => payload);

describe('steps side by side', () => {
  it.each<How>(['ask', 'run'])('are found again, each with its own answer (%s)', async (how) => {
    const servers = deployment();
    // Two items are through, and two are not.
    const first = await servers.start([worker(how), ...helper((item) => item < 2)]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await payloads(servers, 'progress')).toHaveLength(2));
    await wait(SECOND);
    first.kill();
    const next = await servers.start([worker(how), ...helper(() => false)]);
    await untilOver(servers, 'r');
    const all = (await payloads(servers, 'progress')) as Array<{ item: number; got: number }>;
    expect(all.map(({ item }) => item).sort()).toEqual([0, 1, 2, 3]);
    expect(all.every(({ item, got }) => item === got)).toBe(true);
    const log = await servers.log();
    const count = (name: string) => log.filter((it) => it === name).length;
    if (how === 'ask') expect([count('first'), count('second')]).toEqual([4, 4]);
    else expect([count('child.started'), count('child.ended')]).toEqual([8, 8]);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('are found again when nothing in the network says that they were', async () => {
    const servers = deployment();
    const items = [0, 1, 2, 3];
    /** Waits for something outside of the network. */
    const loader = (delays: ReadonlyArray<number | undefined>) =>
      Agent.of('loader')
        .listensTo([Go])
        .emits([Progress])
        .logic(async ({ emit }) => {
          await Promise.all(
            items.map(async (item) => {
              const delay = delays[item];
              await new Promise<void>((resolve) => {
                if (delay !== undefined) setTimeout(resolve, delay);
              });
              emit(Progress.make({ item, got: item }));
            }),
          );
        });
    const first = await servers.start([loader([undefined, 20, undefined, 10])]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await payloads(servers, 'progress')).toHaveLength(2));
    first.kill();
    const next = await servers.start([loader([10, 20, 30, 40])]);
    await untilOver(servers, 'r');
    const all = (await payloads(servers, 'progress')) as Array<{ item: number }>;
    expect(all.map(({ item }) => item).sort()).toEqual(items);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it.each([true, false])('begin each run once (detached: %s)', async (detached) => {
    const items = [0, 1, 2, 3];
    const dug: number[] = [];
    const agents = (delays: ReadonlyArray<number | undefined>) => [
      Agent.of('boss')
        .listensTo([Go])
        .emits([First])
        .logic(async ({ start }) => {
          await Promise.all(
            items.map(async (item) => {
              const delay = delays[item];
              await new Promise<void>((resolve) => {
                if (delay !== undefined) setTimeout(resolve, delay);
              });
              await start(First.make({ item }), { detached });
            }),
          );
        }),
      Agent.of('digger')
        .listensTo([First])
        .logic(async ({ triggerEvent }) => void dug.push(triggerEvent.payload.item)),
    ];
    const servers = deployment();
    const first = await servers.start(agents([undefined, 20, undefined, 10]));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(dug).toEqual([3, 1]));
    await wait(SECOND);
    first.kill();
    const next = await servers.start(agents([10, 20, 30, 40]));
    await untilOver(servers, 'r');
    await waitUntil(() => expect(dug).toHaveLength(4));
    expect(dug.sort()).toEqual(items);
    const log = await servers.log();
    expect(log.filter((name) => name === 'child.started')).toHaveLength(4);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('are known by what a tool is called with, when its calls have no ids', async () => {
    const items = [0, 1, 2, 3];
    const charged: Array<{ item: number; key: string }> = [];
    const charge = Tool.of({ name: 'charge', description: 'Charges an item' })
      .input(S.Struct({ item: S.Number }))
      .output(S.Number)
      .emits([First])
      .define(async ({ input: { item }, emit, once }) => {
        const got = await once('charge', ({ idempotencyKey }) => {
          charged.push({ item, key: idempotencyKey });
          return item;
        });
        emit(First.make({ item }));
        return got;
      });
    const payer = (delays: ReadonlyArray<number | undefined>) =>
      Agent.of('payer')
        .listensTo([Go])
        .emits([Progress])
        .tools([charge])
        .logic(async ({ tools, emit }) => {
          await Promise.all(
            items.map(async (item) => {
              const delay = delays[item];
              await new Promise<void>((resolve) => {
                if (delay !== undefined) setTimeout(resolve, delay);
              });
              emit(Progress.make({ item, got: await tools.get(charge).execute({ item }) }));
            }),
          );
        });
    const servers = deployment();
    const first = await servers.start([payer([undefined, 20, undefined, 10])]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await payloads(servers, 'progress')).toHaveLength(2));
    await wait(SECOND);
    first.kill();
    const next = await servers.start([payer([10, 20, 30, 40])]);
    await untilOver(servers, 'r');
    expect(charged.map(({ item }) => item).sort()).toEqual(items);
    expect(new Set(charged.map(({ key }) => key)).size).toBe(4);
    for (const of of ['first', 'progress']) {
      const all = (await payloads(servers, of)) as Array<{ item: number; got?: number }>;
      expect(all.map(({ item }) => item).sort()).toEqual(items);
      expect(all.every(({ item, got = item }) => got === item)).toBe(true);
    }
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('are those of the agent and of each tool call by themselves', async () => {
    const check = Tool.of({ name: 'check', description: 'Checks an item' })
      .input(S.Struct({ item: S.Number }))
      .output(S.Number)
      .emits([First])
      .define(async ({ input, ask }) => (await ask(First.make(input), FirstDone)).item);
    const agents = (isStuck: (item: number) => boolean) => [
      Agent.of('worker')
        .listensTo([Go])
        .emits([Second, Progress])
        .tools([check])
        .logic(async ({ tools, ask, emit }) => {
          await Promise.all(
            SLOW.map(async (_, item) => {
              await tools.get(check).execute({ item }, { toolCallId: `call ${item}` });
              const got = await ask(Second.make({ item }), SecondDone);
              emit(Progress.make({ item, got: got.item }));
            }),
          );
        }),
      ...helper(isStuck),
    ];
    const servers = deployment();
    const first = await servers.start(agents((item) => item < 3));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await payloads(servers, 'progress')).toHaveLength(1));
    await wait(SECOND);
    first.kill();
    await servers.start(agents(() => false));
    await untilOver(servers, 'r');
    const all = (await payloads(servers, 'progress')) as Array<{ item: number; got: number }>;
    expect(all.map(({ item }) => item).sort()).toEqual([0, 1, 2, 3]);
    expect(all.every(({ item, got }) => item === got)).toBe(true);
  });
});

describe('steps one after the other', () => {
  /** The time is another one each time. */
  const worker = (did: string[]) =>
    Agent.of('worker')
      .listensTo([Go])
      .emits([Second, Progress])
      .logic(async ({ ask, emit }) => {
        for (const item of [0, 1]) {
          const got = await ask(Second.make({ item, at: Date.now() }), SecondDone);
          did.push(`${item}`);
          emit(Progress.make({ item, got: got.item }));
        }
      });

  it('are known by their order when they are not quite the same', async () => {
    const servers = deployment();
    const [a, b]: [string[], string[]] = [[], []];
    const first = await servers.start([worker(a), ...helper((item) => item === 1)]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await payloads(servers, 'second')).toHaveLength(2));
    await wait(SECOND);
    first.kill();
    const next = await servers.start([worker(b), ...helper(() => false)]);
    await untilOver(servers, 'r');
    expect(await payloads(servers, 'second')).toHaveLength(2);
    expect(await payloads(servers, 'progress')).toEqual([
      { item: 0, got: 0 },
      { item: 1, got: 1 },
    ]);
    expect(next.warn).toHaveBeenCalledTimes(1);
    expect(next.warn.mock.calls[0]?.[0]).toMatch(/asked "second" .* another payload/);
  });

  it('are taken again when they are quite different, so the answer is that to the question', async () => {
    const Question = AgentNetworkEvent.of('question', S.Struct({ about: S.String }));
    const Answer = AgentNetworkEvent.of('answer', S.Struct({ to: S.String }));
    const agents = (about: string, done: () => Promise<void>) => [
      Agent.of('writer')
        .listensTo([Go])
        .emits([Question])
        .logic(async ({ ask }) => {
          const { to } = await ask(Question.make({ about }), Answer);
          expect(to).toBe(about);
          await done();
        }),
      Agent.of('expert')
        .listensTo([Question])
        .emits([Answer])
        .logic(async ({ triggerEvent, emit }) =>
          emit(Answer.make({ to: triggerEvent.payload.about })),
        ),
    ];
    const servers = deployment();
    const first = await servers.start(agents('rain', () => new Promise(() => {})));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await payloads(servers, 'answer')).toHaveLength(1));
    await wait(SECOND);
    first.kill();
    const next = await servers.start(agents('snow', async () => {}));
    await untilOver(servers, 'r');
    expect(await payloads(servers, 'answer')).toEqual([{ to: 'rain' }, { to: 'snow' }]);
    expect((await servers.log()).at(-1)).toBe('run.completed');
    expect(next.warn).toHaveBeenCalledTimes(1);
    expect(next.warn.mock.calls[0]?.[0]).toMatch(/asked "question" .* It is new, beside the one/);
  });
});
