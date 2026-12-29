import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { eventually } from './fake-clock.spec-helper.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, SECOND, untilOver, wait, waitUntil } from './recovery.spec-helper.js';

/** Another process carries on the runs of one that is gone (`network.start({ recovery })`). */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Draft = AgentNetworkEvent.of('draft', S.Struct({ by: S.String }));
const Done = AgentNetworkEvent.of('done', S.Struct({ by: S.String }));
const Tick = AgentNetworkEvent.of('tick', S.Struct({}), { transient: true });

type Work = (step: string) => Promise<void> | void;

/** Three agents that hand on work: `go` to the writer, `draft` to the editor and to the clerk. */
const chain = (name: string, work: Work) => [
  Agent.of('writer')
    .listensTo([Go])
    .emits([Draft])
    .logic(async ({ emit }) => {
      await work('writer');
      emit(Draft.make({ by: name }));
    }),
  Agent.of('editor')
    .listensTo([Draft])
    .emits([Done])
    .logic(async ({ emit }) => {
      await work('editor');
      emit(Done.make({ by: name }));
    }),
  Agent.of('clerk')
    .listensTo([Draft])
    .emits([Tick])
    .logic(async () => {
      await work('clerk');
    }),
];

/** Notes what is done, and stops for good at `at`. */
const until = (at?: string) => {
  const did: string[] = [];
  const work: Work = (step) => {
    did.push(step);
    return step === at ? new Promise(() => {}) : undefined;
  };
  return { did, work };
};

describe('a run whose process is killed', () => {
  it('goes on in another one, where only what was not done is done', async () => {
    const servers = deployment();
    const [a, b] = [until('editor'), until()];
    const first = await servers.start(chain('a', a.work));
    const second = await servers.start(chain('b', b.work));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await eventually(() => expect(a.did).toEqual(['writer', 'editor', 'clerk']));
    await vi.advanceTimersByTimeAsync(SECOND);
    first.kill();

    await untilOver(servers, 'r');
    expect(b.did).toEqual(['editor']);
    expect(await servers.log()).toEqual([
      ...['go', 'draft', 'run.recovered', 'done', 'run.completed'],
    ]);
    expect(await servers.events()).toMatchObject([
      {},
      { payload: { by: 'a' } },
      { payload: { attempt: 2 }, meta: { runId: 'r', contextId, depth: 0 } },
      { payload: { by: 'b' } },
      { payload: { reason: 'settled' } },
    ]);
    expect(second.error).not.toHaveBeenCalled();
    expect(second.warn).not.toHaveBeenCalled();
  });

  it('is left alone for as long as its lease', async () => {
    const servers = deployment();
    const [a, b] = [until('writer'), until()];
    const first = await servers.start(chain('a', a.work), { lease: '10 seconds' });
    await servers.start(chain('b', b.work), { lease: '10 seconds' });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(b.did).toEqual([]);

    first.kill();
    await vi.advanceTimersByTimeAsync(7 * SECOND);
    expect(b.did).toEqual([]);
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    expect(b.did).toEqual(['writer', 'editor', 'clerk']);
    await untilOver(servers, 'r');
  });

  it('goes on in the same process when that comes back too late', async () => {
    const servers = deployment();
    const a = until('writer');
    const { app, kill, resume, error } = await servers.start(chain('a', a.work));
    await app.start(Go.make({}), { contextId, runId: 'r' });
    const other = await servers.start(chain('b', until('writer').work));
    kill();
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    other.kill();
    resume();
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    // Twice in the hands of this process, and once in those of the other one.
    expect(a.did).toEqual(['writer', 'writer']);
    expect(error.mock.calls.join()).toContain('lost run r');
    expect(await servers.record('r')).toMatchObject({ open: true, epoch: 3, crashes: 2 });
  });

  it.each([
    ['another one had it meanwhile', true],
    ['nobody else had it', false],
  ])('ends in the process that had ended it, and could not say so, when %s', async (_, hasOther) => {
    const servers = deployment();
    let isAway = false;
    const first = await servers.start(chain('a', until().work), {
      dieAt: ({ name }) => {
        if (isAway || name !== 'runs.close') return undefined;
        isAway = true;
        return 'before';
      },
    });
    const run = await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await first.dead();
    // For its clients it is over: the store may never come back.
    expect((await soon(run.outcome())).status).toBe('completed');
    if (hasOther) {
      const other = await servers.start(chain('b', until().work), {
        dieAt: ({ name }) => (name === 'runs.notes' ? 'before' : undefined),
      });
      await other.dead();
    } else await wait(40 * SECOND);
    first.resume();
    await untilOver(servers, 'r');
    expect((await servers.log()).filter((name) => name === 'done')).toHaveLength(1);
    expect((await servers.log()).at(-1)).toBe('run.completed');
    // The conversation is free.
    await soon((await first.app.start(Go.make({}), { contextId })).outcome());
  });

  it('goes on in the same process, too, when it had failed there for lack of a store', async () => {
    const servers = deployment();
    let answer = (): void => {};
    const did: string[] = [];
    const work: Work = (step) => {
      did.push(step);
      return did.length > 1 ? undefined : new Promise((resolve) => (answer = resolve));
    };
    const { app, kill, resume } = await servers.start(chain('a', work));
    const other = await servers.start(chain('b', until('writer').work));
    const run = await app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(did).toEqual(['writer']));
    kill();
    answer();
    expect(await soon(run.outcome())).toMatchObject({ error: { name: 'NetworkStoreError' } });
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    other.kill();
    resume();

    await untilOver(servers, 'r');
    expect(did).toEqual(['writer', 'writer', 'editor', 'clerk']);
    expect((await servers.log()).slice(-3)).toEqual(['draft', 'done', 'run.completed']);
  });

  it('is only ended when its log says that it is complete', async () => {
    const servers = deployment();
    const a = until();
    const first = await servers.start(chain('a', a.work), { endsOn: Done });
    const { close } = servers.store.runs as NonNullable<typeof servers.store.runs>;
    const closing = vi
      .spyOn(servers.store.runs as { close: typeof close }, 'close')
      .mockImplementation(() => new Promise(() => {}));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await vi.waitFor(async () => expect(await servers.log()).toContain('done'));
    first.kill();
    closing.mockRestore();
    const b = until();
    await servers.start(chain('b', b.work), { endsOn: Done });
    await untilOver(servers, 'r');
    expect(b.did).toEqual([]);
    expect(await servers.log()).toEqual(['go', 'draft', 'done', 'run.completed']);
  });

  it.each([
    ['before another one has it', 10, []],
    ['while another one carries it on', 40, ['editor']],
  ])('is gone with its conversation when that is deleted %s', async (_, seconds, did) => {
    const servers = deployment();
    const first = await servers.start(chain('a', until('editor').work));
    const b = until('editor');
    const second = await servers.start(chain('b', b.work));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await vi.waitFor(async () => expect(await servers.log()).toContain('draft'));
    await vi.advanceTimersByTimeAsync(SECOND); // the clerk is done
    first.kill();
    await vi.advanceTimersByTimeAsync(seconds * SECOND);
    expect(b.did).toEqual(did);
    await soon(second.app.deleteConversation({ contextId }));
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(b.did).toEqual(did);
    expect([await servers.log(), await servers.record('r')]).toEqual([[], undefined]);
    expect(second.error).not.toHaveBeenCalled();
  });

  it('is taken over by an app that starts later, and by one alone', async () => {
    const servers = deployment();
    const first = await servers.start(chain('a', until('editor').work));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await vi.waitFor(async () => expect(await servers.log()).toContain('draft'));
    first.kill();
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    const others = [until(), until(), until()];
    await Promise.all(others.map(({ work }) => servers.start(chain('b', work))));
    await untilOver(servers, 'r');
    expect(others.flatMap(({ did }) => did).filter((step) => step === 'editor')).toEqual([
      'editor',
    ]);
    expect(await servers.log()).toEqual([
      ...['go', 'draft', 'run.recovered', 'done', 'run.completed'],
    ]);
  });
});
