import { Schema as S } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { useFakeProcesses } from './processes.spec-helper.js';
import { type Deployment, type DieAt, deployment, SECOND, wait } from './recovery.spec-helper.js';

/** Which of the runs that a process had when it crashed may be the reason, and what that costs. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({ job: S.String }));
const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
type Job = (own: {
  readonly server: Server;
  readonly step: (n: number) => void;
  readonly once: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}) => Promise<void>;
type Server = Awaited<ReturnType<Deployment['start']>>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const MINUTE = 60 * SECOND;

/** Takes the process down with it, `ms` after it has begun. */
const poison =
  (ms = SECOND): Job =>
  async ({ server }) => {
    await sleep(ms);
    server.kill();
    await sleep(Number.MAX_SAFE_INTEGER);
  };
/** Gets something done every second. */
const walker: Job = async ({ step, once }) => {
  for (let n = 1; n <= 300; n++) {
    await once(`walk ${n}`, () => sleep(SECOND));
    step(n);
  }
};
/** Waits for a model for that long. */
const slow =
  (ms: number): Job =>
  async ({ step, once }) => {
    await once('ask the model', () => sleep(ms));
    step(1);
  };

let isOver = false;
afterEach(() => {
  isOver = true;
});
/** `count` servers. Where one has crashed another one is up a second later. */
type Setup = { readonly count?: number; readonly start?: object; readonly dieAt?: DieAt };
async function serve(jobs: Record<string, Job>, { count = 1, start = {}, dieAt }: Setup = {}) {
  isOver = false;
  const servers = deployment();
  const begun: Array<{ readonly job: string; readonly server: number; readonly at: number }> = [];
  const all: Server[] = [];
  const add = async (): Promise<Server> => {
    const n = all.length;
    const worker = Agent.of('worker')
      .listensTo([Go])
      .emits([Step])
      .logic(async ({ triggerEvent, emit, once }) => {
        const { job } = triggerEvent.payload;
        begun.push({ job, server: n, at: Date.now() });
        await (jobs[job] as Job)({
          server: all[n] as Server,
          step: (n) => emit(Step.make({ n })),
          once,
        });
      });
    const server = await servers.start([worker], {
      start: { maxDuration: '10 hours', ...start },
      ...(dieAt && { dieAt }),
    });
    all.push(server);
    return server;
  };
  const place = async (): Promise<void> => {
    while (!isOver) {
      const server = await add();
      while (!server.isDead() && !isOver) await sleep(SECOND);
      await sleep(SECOND);
    }
  };
  const first = await add();
  for (const job of Object.keys(jobs)) {
    await first.app.start(Go.make({ job }), { contextId: job, runId: job });
  }
  void (async () => {
    while (!first.isDead() && !isOver) await sleep(SECOND);
    await place();
  })();
  for (let i = 1; i < count; i++) void place();
  const record = (job: string) => servers.record(job, job);
  return {
    servers,
    begun,
    all,
    crashes: () => all.filter((server) => server.isDead()).length,
    record,
    /** Resolves with how each of them has ended. */
    ends: async (): Promise<Record<string, unknown>> => {
      const ends: Record<string, unknown> = {};
      for (let left = 2 * 60 * 60; left > 0; left--) {
        for (const job of Object.keys(jobs)) {
          const its = await record(job);
          if (its?.open === false) ends[job] = (its.result as { status: string }).status;
        }
        if (Object.keys(ends).length === Object.keys(jobs).length) break;
        await wait(SECOND);
      }
      return ends;
    },
  };
}
const five = (job: Job): Record<string, Job> =>
  Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`healthy ${n}`, job]));
const fiveCompleted = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`healthy ${n}`, 'completed']));

describe('a run that takes its process down each time', () => {
  it('fails after three times when it is alone', async () => {
    const { ends, crashes, servers } = await serve({ poison: poison() });
    expect(await ends()).toEqual({ poison: 'failed' });
    expect(crashes()).toBe(3);
    const last = (await servers.events('poison')).at(-1);
    expect(last?.payload).toMatchObject({
      error: {
        kind: 'abandoned',
        message: expect.stringContaining(
          '3 processes in a row have crashed, or were silent for too long, while they had it, and it ' +
            'got no further',
        ),
      },
    });
  });

  it.each([
    ['get further each time', walker],
    ['wait for a model for 20 seconds', slow(20 * SECOND)],
    ['wait for a model for 5 minutes', slow(5 * MINUTE)],
  ])(
    'does not take five others with it that %s',
    async (_, job) => {
      const { ends, crashes } = await serve({ ...five(job), poison: poison() });
      expect(await ends()).toEqual({ ...fiveCompleted, poison: 'failed' });
      expect(crashes()).toBe(3);
    },
    60_000,
  );

  it('does not do so with several servers either', async () => {
    const jobs = { ...five(slow(2 * MINUTE)), poison: poison() };
    const { ends, crashes } = await serve(jobs, { count: 3 });
    expect(await ends()).toEqual({ ...fiveCompleted, poison: 'failed' });
    expect(crashes()).toBe(3);
  }, 60_000);

  it.each([1, 2])('is given up after as many times as `maxAttempts` says (%i)', async (times) => {
    const start = { recovery: { maxAttempts: times } };
    const { ends, crashes } = await serve({ poison: poison() }, { start });
    expect(await ends()).toEqual({ poison: 'failed' });
    expect(crashes()).toBe(times);
  });

  it('does not take the others with it when it may do so only twice', async () => {
    const start = { recovery: { maxAttempts: 2 } };
    const { ends } = await serve({ ...five(slow(MINUTE)), poison: poison() }, { start });
    expect(await ends()).toEqual({ ...fiveCompleted, poison: 'failed' });
  }, 60_000);

  it('takes a while each time, and the others not much more', async () => {
    const jobs = { ...five(slow(3 * MINUTE)), poison: poison(90 * SECOND) };
    const { ends } = await serve(jobs);
    const how = await ends();
    expect(how.poison).toBe('failed');
    expect(Object.values(how).filter((it) => it === 'failed').length).toBeLessThanOrEqual(2);
  }, 60_000);
});

it('a run that nobody can read is given up as well, and takes no others with it', async () => {
  const dieAt: DieAt = ({ name, args }) =>
    name === 'readRun' && args[1] === 'poison' ? 'before' : undefined;
  const { ends, crashes, all } = await serve({ ...five(walker), poison: slow(MINUTE) }, { dieAt });
  await wait(5 * SECOND);
  all[0]?.kill();
  expect(await ends()).toEqual({ ...fiveCompleted, poison: 'failed' });
  expect(crashes()).toBe(4);
}, 60_000);

describe('a run whose servers crash for other reasons', () => {
  it('goes on after ten crashes when it got further each time', async () => {
    const { ends, all, crashes, begun } = await serve({ walker });
    for (let n = 1; n <= 10; n++) {
      while (begun.length < n) await wait(SECOND);
      await wait(5 * SECOND);
      all.at(-1)?.kill();
    }
    expect(await ends()).toEqual({ walker: 'completed' });
    expect(crashes()).toBe(10);
  }, 60_000);
});
