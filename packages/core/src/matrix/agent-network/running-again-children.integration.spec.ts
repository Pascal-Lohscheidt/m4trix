import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { contextId, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  SECOND,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';

/** `ctx.run` and `ctx.start` find what they had begun when the process died, whatever became of it. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Dig = AgentNetworkEvent.of('dig', S.Struct({ job: S.String, by: S.optional(S.String) }));
const Dug = AgentNetworkEvent.of('dug', S.Struct({ by: S.String }));
const Heard = AgentNetworkEvent.of('heard', S.Struct({ what: S.String }));

type Step = (step: string) => Promise<void> | void;
/** Where a process stops for good, and what its agents did until then. */
const until = (...at: string[]) => {
  const did: string[] = [];
  const step: Step = (name) => {
    did.push(name);
    return at.includes(name) ? new Promise(() => {}) : undefined;
  };
  return { did, step };
};

/** Runs `jobs` one after the other, each in the conversation of that name, and says what came of it. */
const boss = (step: Step, jobs: readonly string[] = ['a'], by?: string, said: string[] = []) =>
  Agent.of('boss')
    .listensTo([Go])
    .emits([Dig, Heard])
    .logic(async ({ run, emit }) => {
      for (const job of jobs) {
        await step(`begin ${job}`);
        const what = await run(Dig.make({ job, ...(by && { by }) }), {
          until: Dug,
          contextId: job,
        }).then(
          (answer) => answer.by,
          (error: Error) => error.message,
        );
        said.push(what);
        await step(`heard ${job}`);
        emit(Heard.make({ what: `${job}: ${what}` }));
      }
    });
const digger = (by: string, step: Step) =>
  Agent.of('digger')
    .listensTo([Dig])
    .emits([Dug])
    .logic(async ({ triggerEvent, emit }) => {
      const { job } = triggerEvent.payload;
      await step(`dig ${job}`);
      if (job.startsWith('bad')) throw new Error('hard rock');
      emit(Dug.make({ by }));
    });

type Agents = Parameters<Deployment['start']>[0];

/** Begins a run with `agents`, and kills that process when `isThere`. */
async function begin(
  servers: Deployment,
  agents: Agents,
  isThere: () => unknown,
  dieAt?: DieAt,
): Promise<void> {
  const first = await servers.start(agents, dieAt && { dieAt });
  await first.app.start(Go.make({}), { contextId, runId: 'r' });
  await waitUntil(isThere);
  await wait(SECOND);
  first.kill();
}
const heardIn = async (servers: Deployment): Promise<string[]> =>
  (await servers.events())
    .filter(({ name }) => name === 'heard')
    .map(({ payload }) => (payload as { what: string }).what);
/** What the log of a run would be without the crash. */
const whole = async (servers: Deployment, of?: string): Promise<string[]> =>
  (await servers.log(of)).filter((name) => name !== 'run.recovered');
const once = ['go', 'child.started', 'child.ended', 'heard', 'run.completed'];

describe('ctx.run after a crash', () => {
  it('waits for the run that goes on, with the event it had begun with', async () => {
    const servers = deployment();
    const [a, b] = [until('dig a'), until()];
    await begin(servers, [boss(a.step, ['a'], 'x'), digger('a', a.step)], () =>
      expect(a.did).toContain('dig a'),
    );
    const next = await servers.start([boss(b.step, ['a'], 'y'), digger('b', b.step)]);
    await untilOver(servers, 'r');
    expect(b.did.sort()).toEqual(['begin a', 'dig a', 'heard a']);
    expect(await heardIn(servers)).toEqual(['a: b']);
    expect(await whole(servers)).toEqual(once);
    expect(await whole(servers, 'a')).toEqual(['dig', 'dug', 'run.completed']);
    expect((await servers.events('a'))[0]?.payload).toEqual({ job: 'a', by: 'x' });
    expect(next.warn).toHaveBeenCalledTimes(1);
    expect(next.warn).toHaveBeenCalledWith(
      expect.stringContaining('agent "boss" began a run with "dig" once more'),
      expect.anything(),
    );
  });

  it.each([
    ['its answer', 'a', 'a: a'],
    ['its error', 'bad', 'agent "digger": hard rock'],
  ])('gives %s when that run is over', async (_, job, what) => {
    const servers = deployment();
    const [a, b] = [until(`heard ${job}`), until()];
    const said: string[] = [];
    await begin(servers, [boss(a.step, [job], '', said), digger('a', a.step)], () =>
      expect(a.did).toContain(`heard ${job}`),
    );
    await servers.start([boss(b.step, [job], '', said), digger('b', b.step)]);
    await untilOver(servers, 'r');
    // Word for word.
    expect(said).toEqual([said[0], said[0]]);
    expect(b.did).toEqual([`begin ${job}`, `heard ${job}`]);
    expect(await heardIn(servers)).toEqual([expect.stringContaining(what)]);
    expect(await whole(servers)).toEqual(once);
  });

  it('finds a run that the process had no time to tell of', async () => {
    const servers = deployment();
    const b = until();
    const dieAt: DieAt = ({ event }) => (event === 'child.started' ? 'before' : undefined);
    const first = await servers.start([boss(until().step), digger('a', until().step)], { dieAt });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await first.dead();
    expect(await servers.log('a')).toEqual(['dig']);
    await servers.start([boss(b.step), digger('b', b.step)]);
    await untilOver(servers, 'r');
    expect(await heardIn(servers)).toEqual(['a: b']);
    expect(await whole(servers)).toEqual(once);
    expect(await whole(servers, 'a')).toEqual(['dig', 'dug', 'run.completed']);
  });

  it('begins one again that had waited in line for its conversation', async () => {
    const servers = deployment();
    const [a, b] = [until('dig first'), until()];
    const agents = (by: string, step: Step) => [boss(step), digger(by, step)];
    const first = await servers.start(agents('a', a.step));
    await first.app.start(Dig.make({ job: 'first' }), { contextId: 'a', runId: 'first' });
    await waitUntil(() => expect(a.did).toContain('dig first'));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(a.did).toContain('begin a'));
    await wait(SECOND);
    first.kill();
    await servers.start(agents('b', b.step));
    await untilOver(servers, 'r');
    expect(await heardIn(servers)).toEqual(['a: b']);
    expect(await whole(servers, 'a')).toEqual([
      ...['dig', 'dug', 'run.completed', 'dig', 'dug', 'run.completed'],
    ]);
  });

  it.each(['run', 'start'] as const)('does not begin one that was refused (%s)', async (how) => {
    const servers = deployment();
    const [a, b] = [until('dig first', 'heard a'), until()];
    let finish = (): void => {};
    const isFinished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const agents = (step: Step, by: string) => [
      Agent.of('boss')
        .listensTo([Go])
        .emits([Dig, Heard])
        .logic(async ({ run, start, emit }) => {
          const options = { contextId: 'a', whenBusy: 'reject' } as const;
          const dig = Dig.make({ job: 'a' });
          const begun: Promise<unknown> =
            how === 'run' ? run(dig, { until: Dug, ...options }) : start(dig, options);
          const what = await begun.then(
            () => 'begun',
            (error: Error) => `${error.name}: ${error.message}`,
          );
          emit(Heard.make({ what }));
          await step('heard a');
          emit(Heard.make({ what: `still ${what}` }));
        }),
      digger(by, (name) => (name === 'dig first' ? isFinished : step(name))),
    ];
    const first = await servers.start(agents(a.step, 'a'));
    await first.app.start(Dig.make({ job: 'first' }), { contextId: 'a', runId: 'first' });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(a.did).toContain('heard a'));
    finish();
    await untilOver(servers, 'first', 'a');
    await wait(SECOND);
    first.kill();
    const next = await servers.start(agents(b.step, 'b'));
    await untilOver(servers, 'r');
    const busy =
      'ConversationBusyError: The conversation "a" is busy with the run "first": whenBusy is "reject"';
    expect(await heardIn(servers)).toEqual([busy, `still ${busy}`]);
    expect(await servers.log('a')).toEqual(['dig', 'dug', 'run.completed']);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('ends one that its agent does not come to any more, once that is done', async () => {
    const servers = deployment();
    const a = until('dig a');
    await begin(servers, [boss(a.step), digger('a', a.step)], () =>
      expect(a.did).toContain('dig a'),
    );
    const b = until('dig a');
    await servers.start([boss(b.step, []), digger('b', b.step)]);
    await untilOver(servers, 'r');
    expect((await servers.events('a')).at(-1)).toMatchObject({
      name: 'm4trix:run.cancelled',
      payload: { reason: 'parent-ended' },
    });
    expect(await whole(servers)).toEqual(['go', 'child.started', 'child.ended', 'run.completed']);
  });

  it('knows each of several by their order', async () => {
    const servers = deployment();
    const [a, b] = [until('dig c'), until()];
    const jobs = ['a', 'b', 'c', 'd'];
    await begin(servers, [boss(a.step, jobs), digger('a', a.step)], () =>
      expect(a.did).toContain('dig c'),
    );
    await servers.start([boss(b.step, jobs), digger('b', b.step)]);
    await untilOver(servers, 'r');
    expect(await heardIn(servers)).toEqual(['a: a', 'b: a', 'c: b', 'd: b']);
    expect(b.did.filter((step) => step.startsWith('dig'))).toEqual(['dig c', 'dig d']);
  });

  it('is counted for each call of a tool', async () => {
    const agents = (by: string, step: Step) => {
      const hire = Tool.of({ name: 'hire', description: 'Has somebody dig' })
        .input(S.Struct({ job: S.String }))
        .emits([Dig])
        .define(async ({ input: { job }, run }) => {
          // The second call is the first one that begins its run.
          await wait(job === 'a' ? 300 : 100);
          const answer = await run(Dig.make({ job }), { until: Dug, contextId: job });
          return answer.by;
        });
      return [
        Agent.of('boss')
          .listensTo([Go])
          .emits([Heard])
          .tools([hire])
          .logic(async ({ tools, emit }) => {
            const answers = await Promise.all(
              ['a', 'b'].map((job) =>
                tools.get(hire).execute({ job }, { toolCallId: `call ${job}` }),
              ),
            );
            await step('heard');
            emit(Heard.make({ what: JSON.stringify(answers) }));
          }),
        digger(by, step),
      ];
    };
    const servers = deployment();
    const [a, b] = [until('dig a'), until()];
    await begin(servers, agents('a', a.step), () => expect(a.did).toContain('dig a'));
    await servers.start(agents('b', b.step));
    await untilOver(servers, 'r');
    expect(await heardIn(servers)).toEqual([expect.stringMatching(/"b".*"a"/)]);
    expect((await servers.log()).filter((name) => name === 'child.started')).toHaveLength(2);
    expect(b.did.filter((step) => step.startsWith('dig'))).toEqual(['dig a']);
  });
});

describe('ctx.start after a crash', () => {
  /** Begins `jobs` and says who they are. What becomes of them is told by `ear`. */
  const starter = (step: Step, jobs: readonly string[], { detached = false } = {}) =>
    Agent.of('boss')
      .listensTo([Go])
      .emits([Dig, Heard])
      .logic(async ({ start, emit }) => {
        for (const job of jobs) {
          const how = { until: Dug, contextId: job, ...(detached && { detached }) };
          const { runId } = await start(Dig.make({ job }), how as never);
          await step(`began ${job}`);
          emit(Heard.make({ what: `${job}: ${runId}` }));
        }
        await step('done');
      });
  const ear = (step: Step) =>
    Agent.of('ear')
      .listensTo([ChildRunEnded])
      .emits([Heard])
      .logic(async ({ triggerEvent, emit }) => {
        const { contextId: job, status } = triggerEvent.payload;
        await step(`ended ${job}`);
        emit(Heard.make({ what: `${job} ${status}` }));
      });

  it.each([
    ['that goes on', 'dig a', ['dig a', 'ended a']],
    ['that is over', 'ended a', ['ended a']],
  ])('gives the run %s', async (_, last, done) => {
    const servers = deployment();
    const [a, b] = [until(last, 'began a'), until()];
    const agents = (by: string, step: Step) => [starter(step, ['a']), digger(by, step), ear(step)];
    await begin(servers, agents('a', a.step), () => expect(a.did).toContain(last));
    await servers.start(agents('b', b.step));
    await untilOver(servers, 'r');
    const runId = (await servers.events('a'))[0]?.meta.runId;
    expect((await heardIn(servers)).sort()).toEqual(['a completed', `a: ${runId}`]);
    expect(b.did.filter((step) => !step.startsWith('began')).sort()).toEqual(
      [...done, 'done'].sort(),
    );
    expect(await whole(servers, 'a')).toEqual(['dig', 'dug', 'run.completed']);
  });

  describe('of a detached one', () => {
    const agents = (by: string, step: Step) => [
      starter(step, ['a'], { detached: true }),
      digger(by, step),
      ear(step),
    ];
    /** Lets all come to its end, and says what is stored of it. */
    const outcomeIn = async (servers: Deployment) => {
      await untilOver(servers, 'r');
      const [dig] = await servers.events('a');
      await untilOver(servers, dig?.meta.runId as string, 'a');
      await wait(5 * SECOND);
      const count = (all: readonly string[], name: string) =>
        all.filter((it) => it === name).length;
      const log = await servers.log();
      expect(count(log, 'child.started')).toBe(1);
      expect(count(log, 'child.ended')).toBe(1);
      expect(await whole(servers, 'a')).toEqual(['dig', 'dug', 'run.completed']);
      const runId = dig?.meta.runId;
      expect((await heardIn(servers)).sort()).toEqual(['a completed', `a: ${runId}`]);
      const started = (await servers.events()).find(({ name }) => name === 'm4trix:child.started');
      expect(started?.payload).toMatchObject({
        runId,
        detached: true,
        agentId: 'boss',
        event: 'dig',
      });
      expect(count(log.slice(0, log.indexOf('heard')), 'child.started')).toBe(1);
    };

    it('gives the one that its run speaks of', async () => {
      const servers = deployment();
      const a = until('dig a', 'began a');
      await begin(servers, agents('a', a.step), () => expect(a.did).toContain('began a'));
      await servers.start(agents('b', until().step));
      await outcomeIn(servers);
    });

    it('finds the one that its run has not spoken of', async () => {
      const servers = deployment();
      const dieAt: DieAt = ({ event }) => (event === 'child.started' ? 'before' : undefined);
      const first = await servers.start(agents('a', until().step), { dieAt });
      await first.app.start(Go.make({}), { contextId, runId: 'r' });
      await first.dead();
      expect(await servers.log()).toEqual(['go']);
      expect(await servers.log('a')).toContain('dig');
      await servers.start(agents('b', until().step));
      await outcomeIn(servers);
    });

    it('begins the one that had waited in line, with the ids it was said to have', async () => {
      const servers = deployment();
      const a = until('dig first', 'done');
      const first = await servers.start(agents('a', a.step));
      await first.app.start(Dig.make({ job: 'first' }), { contextId: 'a', runId: 'first' });
      await waitUntil(() => expect(a.did).toContain('dig first'));
      await first.app.start(Go.make({}), { contextId, runId: 'r' });
      await waitUntil(() => expect(a.did).toContain('done'));
      await wait(SECOND);
      first.kill();
      const said = (await servers.events()).find(({ name }) => name === 'm4trix:child.started');
      await servers.start(agents('b', until().step));
      await untilOver(servers, 'r');
      await wait(10 * SECOND);
      const { runId } = said?.payload as { runId: string };
      const own = (await servers.events('a')).filter(({ meta }) => meta.runId === runId);
      expect(own.map(({ name }) => name)).toEqual(['dig', 'dug', 'm4trix:run.completed']);
      expect((await heardIn(servers)).sort()).toEqual(['a completed', `a: ${runId}`]);
    });
  });
});
