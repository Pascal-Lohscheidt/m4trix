import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { storeKeyOf } from './history.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  type ProcessOptions,
  SECOND,
  startWith,
  storeCall,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { RunData } from './run-data.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunGuard, RunRecord } from './stores/run-ledger.js';

/** The runs that agents began in a run are carried on with it, as they are a part of it. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Dig = AgentNetworkEvent.of('dig', S.Struct({ job: S.String }));
const Dug = AgentNetworkEvent.of('dug', S.Struct({ job: S.String, by: S.String }));
const Heard = AgentNetworkEvent.of('heard', S.Struct({ what: S.String }));

/** Where a process stops for good, and what it did until then. */
const until = (at?: string) => {
  const did: string[] = [];
  const work = (step: string): Promise<void> | void => {
    did.push(step);
    return step === at ? new Promise(() => {}) : undefined;
  };
  return { did, work };
};
type Work = ReturnType<typeof until>['work'];

/** A boss who begins `jobs` and goes on, diggers for them, and somebody who hears what came of it. */
const team = (by: string, work: Work, jobs: readonly string[] = ['a']) => [
  Agent.of('boss')
    .listensTo([Go])
    .emits([Dig])
    .logic(async ({ start }) => {
      for (const job of jobs) await start(Dig.make({ job }), { until: Dug, contextId: job });
      await work('boss');
    }),
  Agent.of('digger')
    .listensTo([Dig])
    .emits([Dug])
    .logic(async ({ triggerEvent, emit }) => {
      const { job } = triggerEvent.payload;
      await work(`dig ${job}`);
      if (job.startsWith('bad')) throw new Error('hard rock');
      emit(Dug.make({ job, by }));
    }),
  Agent.of('ear')
    .listensTo([ChildRunEnded])
    .emits([Heard])
    .logic(async ({ triggerEvent, emit }) => {
      const { status, result, contextId, error } = triggerEvent.payload;
      const answer = result && Dug.decode(result).payload;
      await work(`hear ${contextId}`);
      emit(Heard.make({ what: `${status} ${contextId} ${answer?.by ?? error?.message}` }));
    }),
];

const start = async (
  servers: Deployment,
  agents: ReturnType<typeof team>,
  options?: ProcessOptions,
) => {
  const process = await servers.start(agents, options);
  await process.app.start(Go.make({}), { contextId, runId: 'r' });
  return process;
};
const heardIn = async (servers: Deployment): Promise<string[]> =>
  (await servers.events())
    .filter(({ name }) => name === 'heard')
    .map(({ payload }) => (payload as { what: string }).what);

describe('a run that was begun in one that is carried on', () => {
  it('goes on as well, and an agent is told of its answer', async () => {
    const servers = deployment();
    const [a, b] = [until('dig a'), until()];
    const first = await start(servers, team('a', a.work));
    await soon(vi.waitFor(() => expect(a.did).toEqual(['boss', 'dig a'])));
    await wait(SECOND);
    first.kill();
    await servers.start(team('b', b.work));
    await untilOver(servers, 'r');

    expect(b.did).toEqual(['dig a', 'hear a']);
    expect(await servers.log('a')).toEqual(['dig', 'run.recovered', 'dug', 'run.completed']);
    expect(await servers.log()).toEqual([
      ...['go', 'child.started', 'run.recovered', 'child.ended', 'heard', 'run.completed'],
    ]);
    expect(await heardIn(servers)).toEqual(['completed a b']);
  });

  it('is told of before the run is over, however long the store takes to keep that', async () => {
    const store = connectionTo(
      createInMemoryNetworkStore({ durable: true }),
      async (name, goOn, args) => {
        const isTold = storeCall(name, args).event === 'child.ended';
        if (isTold) await new Promise((resolve) => setTimeout(resolve, 8 * SECOND));
        return goOn();
      },
    );
    const servers = deployment(store);
    const a = until('dig a');
    const first = await start(servers, team('a', a.work));
    await soon(vi.waitFor(() => expect(a.did).toEqual(['boss', 'dig a'])));
    await wait(SECOND);
    first.kill();
    await servers.start(team('b', until().work));
    await untilOver(servers, 'r');
    expect((await servers.log()).slice(-3)).toEqual(['child.ended', 'heard', 'run.completed']);
  });

  it('is told of when it ended in the process that is gone, with its answer from its log', async () => {
    const servers = deployment();
    const [a, b] = [until('hear a'), until()];
    const first = await start(servers, team('a', a.work));
    await soon(vi.waitFor(() => expect(a.did).toEqual(['boss', 'dig a', 'hear a'])));
    first.kill();
    await servers.start(team('b', b.work));
    await untilOver(servers, 'r');
    expect(b.did).toEqual(['hear a']);
    expect(await heardIn(servers)).toEqual(['completed a a']);
  });

  it.each([
    ['completed', 'a', 'completed a a'],
    ['failed', 'bad', 'failed bad hard rock'],
  ])('is told of when it %s and the process was gone before it could say so', async (status, job, what) => {
    const servers = deployment();
    const dieAt: DieAt = ({ event }) => (event === 'child.ended' ? 'before' : undefined);
    const first = await start(servers, team('a', until().work, [job]), { dieAt });
    await first.dead();
    expect((await servers.log(job)).at(-1)).toBe(`run.${status}`);

    const b = until();
    await servers.start(team('b', b.work, [job]));
    await untilOver(servers, 'r');
    expect(b.did).toEqual([`hear ${job}`]);
    expect(await heardIn(servers)).toEqual([what]);
    expect(await servers.log()).toEqual([
      ...['go', 'child.started', 'run.recovered', 'child.ended', 'heard', 'run.completed'],
    ]);
  });

  it('is told of when its conversation is deleted by then, with no more than the name of its answer', async () => {
    const servers = deployment();
    const a = until('hear a');
    const first = await start(servers, team('a', a.work));
    await soon(vi.waitFor(() => expect(a.did).toContain('hear a')));
    await wait(SECOND);
    first.kill();
    await servers.store.deleteContext?.(storeKeyOf({ contextId: 'a' }));
    const heard = vi.fn();
    const [boss, digger] = team('b', until().work);
    const ear = Agent.of('ear')
      .listensTo([ChildRunEnded])
      .logic(async ({ triggerEvent }) => heard(triggerEvent.payload));
    await servers.start([boss, digger, ear] as unknown as ReturnType<typeof team>);
    await untilOver(servers, 'r');
    const result = { name: 'dug', meta: { eventId: expect.any(String) } };
    expect(heard.mock.calls).toEqual([[expect.objectContaining({ status: 'completed', result })]]);
  });

  it.each([
    'logic',
    'tool',
  ])('is introduced when the process was gone before it could say that it began (%s)', async (by) => {
    const servers = deployment();
    const agents = (work: Work) => {
      const [boss, ...others] = team('x', work);
      const hire = Tool.of({ name: 'hire', description: 'Has somebody dig' })
        .emits([Dig])
        .define(async ({ start }) => {
          await start(Dig.make({ job: 'a' }), { until: Dug, contextId: 'a' });
          return 'hired';
        });
      const bossWithTool = Agent.of('boss')
        .listensTo([Go])
        .emits([Dig])
        .tools([hire])
        .logic(async ({ tools }) => {
          await tools.get(hire).execute({}, { toolCallId: 'call-1' });
          await work('boss');
        });
      return [by === 'tool' ? bossWithTool : boss, ...others] as ReturnType<typeof team>;
    };
    const dieAt: DieAt = ({ event }) => (event === 'child.started' ? 'before' : undefined);
    const first = await start(servers, agents(until().work), { dieAt });
    await first.dead();
    expect(await servers.log('a')).toEqual(['dig']);
    const second = await servers.start(agents(until('boss').work));
    await wait(60 * SECOND);
    const events = await servers.events();
    expect(events.map(({ name }) => name).slice(0, 3)).toEqual([
      ...['go', 'm4trix:run.recovered', 'm4trix:child.started'],
    ]);
    const [go, , started] = events;
    const ended = events.find(({ meta }) => meta.causationId === started?.meta.eventId);

    const [dig] = await servers.events('a');
    expect(started).toMatchObject({
      meta: { runId: 'r', causationId: go?.meta.eventId, depth: 1 },
      payload: { runId: dig?.meta.runId, contextId: 'a', event: 'dig', agentId: 'boss' },
    });
    expect(started?.meta.toolCallId).toBe(by === 'tool' ? 'call-1' : undefined);
    expect(ended).toMatchObject({ meta: { causationId: started?.meta.eventId, depth: 0 } });
    expect(second.error).not.toHaveBeenCalled();
  });

  it('ends with the one it was begun in when only that is over', async () => {
    let child = '';
    // The store does not take the end of the child.
    const store = connectionTo(
      createInMemoryNetworkStore({ durable: true }),
      (name, goOn, args) => {
        const { runId } = storeCall(name, args);
        return name === 'runs.close' && runId === child ? new Promise(() => {}) : goOn();
      },
    );
    const servers = deployment(store);
    const a = until('dig a');
    const first = await start(servers, team('a', a.work), {
      dieAt: ({ name, runId }) => (name === 'runs.close' && runId === 'r' ? 'after' : undefined),
    });
    await soon(vi.waitFor(() => expect(a.did).toContain('dig a')));
    child = (await servers.events('a'))[0]?.meta.runId as string;
    const runId = child;
    first.app.cancel('r');
    await first.dead();
    expect(await servers.record('r')).toMatchObject({ open: false });
    expect(await servers.record(runId, 'a')).toMatchObject({ open: true });

    child = '';
    const b = until();
    await servers.start(team('b', b.work));
    await untilOver(servers, runId, 'a');
    expect(b.did).toEqual([]);
    const events = await servers.events('a');
    expect(events.map(({ name }) => name)).toEqual(['dig', 'm4trix:run.cancelled']);
    expect(events[1]?.payload).toEqual({ reason: 'parent-ended' });
  });

  it('ends with the one it was begun in when that cannot go on', async () => {
    const servers = deployment();
    const agents = (work: Work) => {
      const [boss, ...others] = team('x', work);
      return [boss?.afterCrash('fail'), ...others] as ReturnType<typeof team>;
    };
    const did: string[] = [];
    const first = await start(
      servers,
      agents((step) => {
        did.push(step);
        return step.startsWith('hear') ? undefined : new Promise(() => {});
      }),
    );
    await soon(vi.waitFor(() => expect(did.sort()).toEqual(['boss', 'dig a'])));
    await wait(SECOND);
    first.kill();
    const b = until();
    await servers.start(agents(b.work));
    const record = await untilOver(servers, 'r');
    expect(record?.result).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'abandoned' } },
    });
    const [dig] = await servers.events('a');
    await untilOver(servers, dig?.meta.runId as string, 'a');
    expect(b.did).toEqual([]);
    expect(await servers.log('a')).toEqual(['dig', 'run.cancelled']);
    expect(await servers.log()).toEqual(['go', 'child.started', 'child.ended', 'run.failed']);
  });

  it.each([
    ['completed with an answer', 'a', { until: Dug }, 'completed', { event: 'dug' }],
    ['settled', 'a', {}, 'completed', { reason: 'settled' }],
    ['failed', 'bad', { until: Dug }, 'failed', { error: { message: 'hard rock' } }],
    ['was cancelled', 'long', { until: Dug }, 'cancelled', { reason: 'requested' }],
  ])('ends as the one it was begun in has said when the store had not taken that: it %s', async (_, job, options, status, payload) => {
    let isSlow = true;
    const store = connectionTo(
      createInMemoryNetworkStore({ durable: true }),
      (name, goOn, args) => {
        const { runId } = storeCall(name, args);
        return isSlow && name === 'runs.close' && runId !== 'r' ? new Promise(() => {}) : goOn();
      },
    );
    const servers = deployment(store);
    const agents = (work: Work) => {
      const [, ...others] = team('a', work);
      const boss = Agent.of('boss')
        .listensTo([Go])
        .emits([Dig])
        .logic(async ({ start }) => {
          const run = await start(Dig.make({ job }), { ...options, contextId: job });
          if (job === 'long') await run.cancel();
        });
      return [boss, ...others] as unknown as ReturnType<typeof team>;
    };
    const dieAt: DieAt = ({ event }) => (event === 'child.ended' ? 'after' : undefined);
    const work: Work = (step) => (step === 'dig long' ? new Promise(() => {}) : undefined);
    const first = await start(servers, agents(work), { dieAt });
    await first.dead();
    const runId = (await servers.events(job))[0]?.meta.runId as string;
    expect(await servers.record(runId, job)).toMatchObject({ open: true });

    isSlow = false;
    const b = until();
    await servers.start(agents(b.work));
    const record = await untilOver(servers, runId, job);
    expect(record?.result).toMatchObject({ status, payload });
    expect((await servers.log(job)).at(-1)).toBe(`run.${status}`);
    await untilOver(servers, 'r');
    expect(b.did).toEqual([`hear ${job}`]);
  });

  it.each([
    ['to begin it', 'runs.open', 'dig'],
    ['to store what it said', 'append', 'dug'],
  ])('goes on in a process that has it back, and fails only then %s', async (_, call, event) => {
    const servers = deployment();
    let isAway = false;
    let isBack = false;
    let failNow = (): void => {};
    const answered = new Promise<void>((resolve) => {
      failNow = resolve;
    });
    const store = connectionTo(servers.store, async (name, goOn, args) => {
      if (isAway) throw new Error('the store is down');
      const { event: about } = storeCall(name, args);
      const isOfBefore = name !== 'append' || (args[2] as RunGuard).epoch === 1;
      if (name !== call || about !== event || !isOfBefore) return goOn();
      if (!isBack) {
        // The store has begun it, and the process does not hear that.
        if (name === 'runs.open') await goOn();
        isAway = true;
        await answered;
      }
      if (name === 'append') throw new Error('the store is down');
      // Somebody else has it by now.
      return goOn();
    });
    let finish: (() => void) | undefined;
    const work = (step: string): Promise<void> | void => {
      if (!isBack || step !== 'dig a') return;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const first = await startWith(store, team('a', work), { storeTimeout: '1 hour' });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    const b = until('dig a');
    const second = await servers.start(team('b', b.work));
    await waitUntil(() => expect(b.did).toContain('dig a'));

    second.kill();
    [isAway, isBack] = [false, true];
    await waitUntil(() => expect(finish).toBeDefined());
    failNow();
    await wait(5 * SECOND);
    finish?.();
    await untilOver(servers, 'r');
    expect(await servers.log('a')).toEqual([
      ...['dig', 'run.recovered', 'run.recovered', 'dug', 'run.completed'],
    ]);
  });

  it('that waited in line for its conversation is begun again by the agent that wanted it', async () => {
    const servers = deployment();
    const [a, b] = [until('dig a'), until()];
    const first = await servers.start(team('a', a.work));
    // In the way of the child.
    await first.app.start(Dig.make({ job: 'a' }), { contextId: 'a', runId: 'before' });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(vi.waitFor(() => expect(a.did).toEqual(['dig a', 'boss'])));
    await wait(SECOND);
    const record = (await servers.record('r')) as RunRecord;
    expect(await servers.store.runs?.notes(record)).toEqual([]);
    first.kill();
    await servers.start(team('b', b.work));
    await untilOver(servers, 'before', 'a');
    await untilOver(servers, 'r');
    expect(b.did.filter((step) => step === 'dig a')).toHaveLength(2);
    expect(await heardIn(servers)).toEqual(['completed a b']);
  });

  it('counts for the limits of the one it was begun in, with what it used', async () => {
    const servers = deployment();
    const agents = (work: Work) => [
      ...team('x', work, ['a', 'b']),
      Agent.of('counter')
        .listensTo([Dig])
        .logic(async ({ reportUsage }) => reportUsage({ inputTokens: 5, outputTokens: 1 })),
    ];
    const a = until('hear b');
    const first = await servers.start(agents(a.work) as never);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(vi.waitFor(() => expect(a.did).toContain('hear b')));
    await wait(SECOND);
    first.kill();
    await servers.start(agents(until().work) as never);
    const { result } = (await untilOver(servers, 'r')) ?? {};
    expect((result as { payload: { usage: unknown } }).payload.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
    });
  });
});

describe('the record of a run', () => {
  it('says which agent began it, and that nobody waits for it', async () => {
    const servers = deployment();
    await start(servers, team('a', until('dig a').work));
    await soon(vi.waitFor(async () => expect(await servers.log('a')).toEqual(['dig'])));
    const [dig] = await servers.events('a');
    const record = await servers.record(dig?.meta.runId as string, 'a');
    expect((record?.data as RunData).begunBy).toMatchObject({ agentId: 'boss' });
    expect((record?.data as RunData).begunBy?.isAwaited).toBeUndefined();
  });
});
