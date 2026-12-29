import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import type { AfterCrash } from '../after-crash.js';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, soon, Token, useFakeProcesses } from './processes.spec-helper.js';
import {
  type DieAt,
  type Deployment,
  deployment,
  type ProcessOptions,
  SECOND,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';

/** An agent that was at work when its process died runs again, and does nothing twice. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Draft = AgentNetworkEvent.of('draft', S.Struct({ n: S.Number, by: S.optional(S.String) }));
const Note = AgentNetworkEvent.of('note', S.Struct({ of: S.String, n: S.Number }));
const Read = AgentNetworkEvent.of('read', S.Struct({ n: S.Number }));

const never = (): Promise<void> => new Promise(() => {});
const payloadsOf = (events: readonly StoredEvent[], name: string): unknown[] =>
  events.filter((event) => event.name === name).map(({ payload }) => payload);

/** Begins a run in a process that is killed once `isThere`, and has another one carry it on. */
async function crashOnce(
  servers: Deployment,
  first: Parameters<Deployment['start']>,
  isThere: () => boolean | Promise<boolean>,
  then: Parameters<Deployment['start']>,
) {
  const before = await servers.start(...first);
  await before.app.start(Go.make({}), { contextId, runId: 'r' });
  await waitUntil(async () => expect(await isThere()).toBe(true));
  await wait(SECOND);
  before.kill();
  const after = await servers.start(...then);
  await untilOver(servers, 'r');
  return after;
}

describe('an agent whose process dies while it is at work', () => {
  /** Three drafts, with a break after the first two. */
  const writer = (by: string, attempts: number[], pause: () => Promise<void> | undefined) =>
    Agent.of('writer')
      .listensTo([Go])
      .emits([Draft, Token])
      .logic(async ({ emit, attempt }) => {
        attempts.push(attempt);
        for (const n of [1, 2]) emit(Draft.make({ n, by }));
        emit(Token.make({ n: 1 }));
        await pause();
        emit(Draft.make({ n: 3, by }));
      });
  const reader = (got: number[]) =>
    Agent.of('reader')
      .listensTo([Draft])
      .emits([Read])
      .logic(async ({ triggerEvent, emit, attempt }) => {
        expect(attempt).toBe(1);
        got.push(triggerEvent.payload.n);
        emit(Read.make({ n: triggerEvent.payload.n }));
      });

  it('runs again, and its emits that are stored are not emitted again', async () => {
    const servers = deployment();
    const [attempts, got]: [number[], number[]] = [[], []];
    const next = await crashOnce(
      servers,
      [[writer('a', attempts, never), reader(got)]],
      () => got.length === 2,
      [[writer('a', attempts, async () => {}), reader(got)]],
    );
    expect(attempts).toEqual([1, 2]);
    expect(got).toEqual([1, 2, 3]);
    expect(await servers.log()).toEqual([
      ...['go', 'draft', 'draft', 'read', 'read', 'run.recovered', 'draft', 'read'],
      'run.completed',
    ]);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('keeps what is stored when it says something else this time, and says so once', async () => {
    const servers = deployment();
    const got: number[] = [];
    const next = await crashOnce(
      servers,
      [[writer('a', [], never), reader(got)]],
      () => got.length === 2,
      [[writer('b', [], async () => {}), reader(got)]],
    );
    expect(payloadsOf(await servers.events(), 'draft')).toEqual([
      ...[
        { n: 1, by: 'a' },
        { n: 2, by: 'a' },
        { n: 3, by: 'b' },
      ],
    ]);
    expect(next.warn).toHaveBeenCalledTimes(1);
    expect(next.warn).toHaveBeenCalledWith(
      expect.stringContaining('ctx.once(key, fn)'),
      expect.objectContaining({ event: 'draft', agentId: 'writer', runId: 'r' }),
    );
  });

  it('counts the processes, and begins at 1 with an event that is new', async () => {
    const servers = deployment();
    const attempts: number[] = [];
    const got: number[] = [];
    const agents = [writer('a', attempts, never), reader(got)];
    const processes = [await servers.start(agents)];
    await processes[0]?.app.start(Go.make({}), { contextId, runId: 'r' });
    for (let n = 1; n < 3; n++) {
      await waitUntil(() => expect(attempts).toHaveLength(n));
      await wait(SECOND);
      processes.at(-1)?.kill();
      processes.push(
        await servers.start(n < 2 ? agents : [writer('a', attempts, async () => {}), reader(got)]),
      );
    }
    await untilOver(servers, 'r');
    expect(attempts).toEqual([1, 2, 3]);
    expect(got).toEqual([1, 2, 3]);
  });

  it('reads more in the history than the first time, also what it had emitted itself', async () => {
    const servers = deployment();
    const read: string[][] = [];
    const looker = (pause: () => Promise<void> | undefined) =>
      Agent.of('looker')
        .listensTo([Go])
        .emits([Draft])
        .logic(async ({ history, emit }) => {
          const { events } = await history.context({ events: [Go, Draft] });
          read.push(events.map(({ name }) => name));
          emit(Draft.make({ n: 1 }));
          await pause();
        });
    await crashOnce(
      servers,
      [[looker(never)]],
      async () => (await servers.log()).includes('draft'),
      [[looker(async () => {})]],
    );
    expect(read).toEqual([['go'], ['go', 'draft']]);
  });

  it('begins from the start when nothing was stored of it', async () => {
    const servers = deployment();
    const got: number[] = [];
    const dieAt: DieAt = ({ event }) => (event === 'draft' ? 'before' : undefined);
    const agents = [writer('a', [], async () => {}), reader(got)];
    const first = await servers.start(agents, { dieAt });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await first.dead();
    await servers.start(agents);
    await untilOver(servers, 'r');
    expect(got).toEqual([1, 2, 3]);
  });

  it('is not run again when it was done, also when it had failed', async () => {
    const servers = deployment();
    const did: string[] = [];
    const agents = (isLast: boolean) => [
      Agent.of('clumsy')
        .listensTo([Go])
        .logic(async () => {
          did.push('clumsy');
          throw new Error('oops');
        }),
      Agent.of('quick')
        .listensTo([Go])
        .logic(async () => void did.push('quick')),
      Agent.of('slow')
        .listensTo([Go])
        .logic(async () => {
          did.push('slow');
          if (!isLast) await never();
        }),
    ];
    const setup: ProcessOptions = { onAgentError: 'continue' };
    await crashOnce(servers, [agents(false), setup], () => did.length === 3, [agents(true), setup]);
    expect(did).toEqual(['clumsy', 'quick', 'slow', 'slow']);
    expect(await servers.log()).toEqual(['go', 'agent.error', 'run.recovered', 'run.completed']);
  });
});

describe('a tool that was at work when the process died', () => {
  it('has its emits counted for each of its calls', async () => {
    const servers = deployment();
    /** How far the call `x` comes, and then `y`: both at once, and the slower one is first. */
    const taster = (stopAt: number) => {
      const taste = Tool.of({ name: 'taste', description: 'Tastes it, twice' })
        .input(S.Struct({ what: S.String }))
        .emits([Note])
        .define(async ({ input: { what }, emit }) => {
          for (let n = 1; n <= 2; n++) {
            await new Promise((resolve) => setTimeout(resolve, what === 'x' ? 20 : 10));
            if (what === 'x' && n === stopAt) await never();
            emit(Note.make({ of: what, n }));
          }
        });
      return Agent.of('cook')
        .listensTo([Go])
        .emits([Note])
        .tools([taste])
        .logic(async ({ tools, emit }) => {
          emit(Note.make({ of: 'cook', n: 1 }));
          const calls = ['x', 'y'].map((what) =>
            tools.get(taste).execute({ what }, { toolCallId: `call ${what}` }),
          );
          await Promise.all(calls);
        });
    };
    const notes = async () => payloadsOf(await servers.events(), 'note');
    const next = await crashOnce(servers, [[taster(1)]], async () => (await notes()).length === 3, [
      [taster(0)],
    ]);
    expect(await notes()).toEqual([
      { of: 'cook', n: 1 },
      ...[1, 2].map((n) => ({ of: 'y', n })),
      ...[1, 2].map((n) => ({ of: 'x', n })),
    ]);
    expect(next.warn).not.toHaveBeenCalled();
  });
});

describe('.afterCrash', () => {
  const agent = (mode: AfterCrash, did: number[], pause: () => Promise<void> | undefined) =>
    Agent.of('payer')
      .listensTo([Go])
      .emits([Draft])
      .afterCrash(mode)
      .logic(async ({ emit, attempt }) => {
        did.push(attempt);
        emit(Draft.make({ n: attempt }));
        await pause();
      });
  const nothing = async (): Promise<void> => {};

  it("'continue' publishes all that it emits, as that is new", async () => {
    const servers = deployment();
    const did: number[] = [];
    const next = await crashOnce(
      servers,
      [[agent('continue', did, never)]],
      () => did.length === 1,
      [[agent('continue', did, nothing)]],
    );
    expect(await servers.log()).toEqual(['go', 'draft', 'run.recovered', 'draft', 'run.completed']);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it("'fail' fails the run instead of beginning again, and says why", async () => {
    const servers = deployment();
    const did: number[] = [];
    await crashOnce(servers, [[agent('fail', did, never)]], () => did.length === 1, [
      [agent('fail', did, nothing)],
    ]);
    expect(did).toEqual([1]);
    const { payload } = (await servers.events()).at(-1) as StoredEvent;
    expect(payload).toMatchObject({
      error: {
        kind: 'abandoned',
        message: expect.stringContaining('agent "payer" was at work on "go"'),
      },
    });
  });

  it("'fail' lets an agent begin that had not begun", async () => {
    const servers = deployment();
    const did: number[] = [];
    const dieAt: DieAt = ({ name }) => (name === 'runs.note' ? 'before' : undefined);
    const first = await servers.start([agent('fail', did, nothing)], { dieAt });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await first.dead();
    expect(did).toEqual([]);
    await servers.start([agent('fail', did, nothing)]);
    await untilOver(servers, 'r');
    expect(did).toEqual([2]);
    expect(await servers.log()).toEqual(['go', 'run.recovered', 'draft', 'run.completed']);
  });

  it("'fail' does not begin when the store does not take the note of it", async () => {
    const { store, log } = deployment();
    let isDown = false;
    const broken = connectionTo(store, async (name, goOn) => {
      if (isDown && name === 'runs.note') throw new Error('the store is full');
      return goOn();
    });
    const did: number[] = [];
    const { app } = await deployment(broken).start([agent('fail', did, nothing)]);
    isDown = true;
    const run = await app.start(Go.make({}), { contextId });
    const outcome = await soon(run.outcome());
    expect(outcome).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'store-error' } },
    });
    expect(JSON.stringify(outcome)).toContain('a note that agent');
    expect(did).toEqual([]);
    expect(await log()).toEqual(['go', 'run.failed']);
  });
});
