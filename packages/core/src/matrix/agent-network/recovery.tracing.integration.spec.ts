import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import {
  type NetworkRunStart,
  type NetworkTracer,
  noopNetworkTracer,
  noopRunTraceScope,
} from '../tracing/network-tracer.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, type ProcessOptions, storeCall, untilOver } from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** A tracer can tell a run that goes on from one that begins, and finds its place in the trace. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Dig = AgentNetworkEvent.of('dig', S.Struct({}));
const Dug = AgentNetworkEvent.of('dug', S.Struct({}));
const Build = AgentNetworkEvent.of('build', S.Struct({}));
const Built = AgentNetworkEvent.of('built', S.Struct({}));

/** A boss who begins one run in its own and a detached one, both of which take as long as `work`. */
const team = (work: () => Promise<void> | void) => [
  Agent.of('boss')
    .listensTo([Go])
    .emits([Dig, Build])
    .logic(async ({ start }) => {
      await start(Dig.make({}), { until: Dug, contextId: 'pit', runId: 'part' });
      await start(Build.make({}), {
        until: Built,
        contextId: 'yard',
        runId: 'own',
        detached: true,
      });
    }),
  Agent.of('digger')
    .listensTo([Dig])
    .emits([Dug])
    .logic(async ({ emit }) => {
      await work();
      emit(Dug.make({}));
    }),
  Agent.of('builder')
    .listensTo([Build])
    .emits([Built])
    .logic(async ({ emit }) => {
      await work();
      emit(Built.make({}));
    }),
];

/** A tracer that takes `answersAfter` milliseconds to take note of the start of a run. */
function recorder({ answersAfter = 0 } = {}) {
  const started = new Map<string, NetworkRunStart>();
  const ended: string[] = [];
  /** What it was told of runs that it did not know yet. */
  const unknown: string[] = [];
  let flushedAfter = 0;
  const heardOf = (what: string, runId: string): void => {
    if (!started.has(runId)) unknown.push(`${what} of ${runId}`);
  };
  const networkTracer: NetworkTracer = {
    ...noopNetworkTracer,
    onRunStart: async (run) => {
      expect(started.has(run.runId)).toBe(false);
      if (run.parent) heardOf(`child ${run.runId}`, run.parent.runId);
      if (answersAfter > 0) await new Promise((resolve) => setTimeout(resolve, answersAfter));
      started.set(run.runId, run);
    },
    onEventPublish: async ({ name, meta }) => heardOf(name, meta.runId),
    onAgentInvokeStart: async ({ agentId, trigger }) => {
      heardOf(agentId, trigger.meta.runId);
      return noopRunTraceScope(trigger.meta);
    },
    flush: async () => {
      flushedAfter = ended.length;
    },
    onRunEnd: async ({ runId }, _error, options) =>
      void ended.push(`${runId} ${options?.status}${options?.goesOnElsewhere ? ' elsewhere' : ''}`),
  };
  return {
    ...{ started, ended, unknown, networkTracer },
    /** How many runs had ended when it was told to write all it has. */
    get flushedAfter() {
      return flushedAfter;
    },
  };
}

describe('what a tracer is told of a run whose process is gone', () => {
  it('says in the next process that it goes on, and where it belongs', async () => {
    const servers = deployment();
    const [first, next] = [recorder(), recorder()];
    const one = await servers.start(
      team(() => new Promise(() => {})),
      { networkTracer: first.networkTracer },
    );
    await one.app.start(Go.make({}), { contextId, runId: 'top' });
    await soon(vi.waitFor(() => expect(first.started.size).toBe(3)));
    for (const run of first.started.values()) expect(run).not.toHaveProperty('resumed');
    one.kill();

    await servers.start(
      team(() => {}),
      { networkTracer: next.networkTracer },
    );
    await untilOver(servers, 'top');
    await untilOver(servers, 'own', 'yard');
    await soon(vi.waitFor(() => expect(next.ended).toHaveLength(3)));

    const begunBy = { runId: 'top', agentId: 'boss' };
    expect(Object.fromEntries(next.started)).toEqual({
      top: { runId: 'top', contextId, event: 'go', resumed: true },
      part: {
        ...{ runId: 'part', contextId: 'pit', event: 'dig', resumed: true },
        parent: { ...begunBy, scope: expect.objectContaining({ runId: 'top' }) },
      },
      own: {
        ...{ runId: 'own', contextId: 'yard', event: 'build', resumed: true },
        detachedFrom: { ...begunBy, contextId },
      },
    });
    expect(next.ended.sort()).toEqual(['own ok', 'part ok', 'top ok']);
  });

  it('says whose they are, in each process', async () => {
    const servers = deployment();
    const [first, next] = [recorder(), recorder()];
    const one = await servers.start(
      team(() => new Promise(() => {})),
      { networkTracer: first.networkTracer },
    );
    await one.app.start(Go.make({}), { contextId, runId: 'top', principal: { id: 'ada' } });
    await soon(vi.waitFor(() => expect(first.started.size).toBe(3)));
    one.kill();
    await servers.start(
      team(() => {}),
      { networkTracer: next.networkTracer },
    );
    await soon(vi.waitFor(() => expect(next.ended).toHaveLength(3)));

    expect(next.ended.sort()).toEqual(['own ok', 'part ok', 'top ok']);
    for (const { started } of [first, next]) {
      expect([...started.values()].map(({ principalId }) => principalId)).toEqual(
        Array.from({ length: 3 }, () => 'ada'),
      );
    }
  });

  it('says so before it says anything of what goes on in it, the outer run first', async () => {
    const servers = deployment();
    const [first, next] = [recorder(), recorder({ answersAfter: 200 })];
    const one = await servers.start(
      team(() => new Promise(() => {})),
      { networkTracer: first.networkTracer },
    );
    await one.app.start(Go.make({}), { contextId, runId: 'top' });
    await soon(vi.waitFor(() => expect(first.started.size).toBe(3)));
    one.kill();
    await servers.start(
      team(() => {}),
      { networkTracer: next.networkTracer },
    );
    await untilOver(servers, 'top');
    await untilOver(servers, 'own', 'yard');
    await soon(vi.waitFor(() => expect(next.ended).toHaveLength(3)));
    expect(first.unknown).toEqual([]);
    expect(next.unknown).toEqual([]);
  });

  it('says in the first one that it goes on elsewhere, once that hears of it', async () => {
    const servers = deployment();
    const [first, next] = [recorder(), recorder()];
    let goOn = (): void => {};
    const one = await servers.start(
      team(
        () =>
          new Promise<void>((resolve) => {
            const before = goOn;
            goOn = () => {
              before();
              resolve();
            };
          }),
      ),
      { networkTracer: first.networkTracer },
    );
    await one.app.start(Go.make({}), { contextId, runId: 'top' });
    await soon(vi.waitFor(() => expect(first.started.size).toBe(3)));
    one.kill();
    await servers.start(
      team(() => {}),
      { networkTracer: next.networkTracer },
    );
    await untilOver(servers, 'top');
    await untilOver(servers, 'own', 'yard');
    expect(first.ended).toEqual([]);

    one.resume();
    goOn();
    await soon(vi.waitFor(() => expect(first.ended).toHaveLength(3)));
    expect(first.ended.sort()).toEqual([
      'own cancelled elsewhere',
      'part cancelled elsewhere',
      'top cancelled elsewhere',
    ]);
  });

  describe('that nobody carries on', () => {
    /**
     * A server is gone while the runs of a boss go on: `top`, `part` in it, and a detached one. When
     * it was stopped, it has said that they go on elsewhere.
     */
    const orphans = async (setup: ProcessOptions = {}, isStopped = false) => {
      const servers = deployment();
      const first = recorder();
      const one = await servers.start(
        team(() => new Promise(() => {})),
        { ...setup, networkTracer: first.networkTracer },
      );
      const principal = { id: 'ada' };
      await one.app.start(Go.make({}), { contextId, runId: 'top', principal });
      await soon(vi.waitFor(() => expect(first.started.size).toBe(3)));
      if (isStopped) await soon(one.app.stop());
      else one.kill();
      const next = recorder();
      return { servers, first, next, principal, networkTracer: next.networkTracer };
    };
    const begunBy = { runId: 'top', agentId: 'boss' };
    const principalId = 'ada';
    const asBefore = {
      top: { runId: 'top', contextId, principalId, event: 'go', resumed: true },
      part: {
        ...{ runId: 'part', contextId: 'pit', principalId, event: 'dig', resumed: true },
        parent: { ...begunBy, scope: expect.objectContaining({ runId: 'top', contextId }) },
      },
      own: {
        ...{ runId: 'own', contextId: 'yard', principalId, event: 'build', resumed: true },
        detachedFrom: { ...begunBy, contextId },
      },
    };

    it('says that they have failed, in their place in the trace', async () => {
      const { servers, next, networkTracer } = await orphans();
      await servers.start(
        team(() => {}),
        { networkTracer, start: { recovery: { principal: () => undefined } } },
      );
      await soon(vi.waitFor(() => expect(next.ended).toHaveLength(3)));
      expect(Object.fromEntries(next.started)).toEqual(asBefore);
      expect(next.unknown).toEqual([]);
      expect(next.ended.sort()).toEqual(['own error', 'part error', 'top error']);
      await soon(vi.waitFor(() => expect(next.flushedAfter).toBe(3)));
    });

    it('says so of those that a server has handed over', async () => {
      const { servers, first, next, networkTracer } = await orphans({}, true);
      const elsewhere = ['own', 'part', 'top'].map((runId) => `${runId} cancelled elsewhere`);
      expect(first.ended.sort()).toEqual(elsewhere);
      await servers.start(
        team(() => {}),
        { networkTracer, start: { recovery: { principal: () => undefined } } },
      );
      await soon(vi.waitFor(() => expect(next.ended).toHaveLength(3)));
      expect(Object.fromEntries(next.started)).toEqual(asBefore);
      expect(next.unknown).toEqual([]);
      expect(next.ended.sort()).toEqual(['own error', 'part error', 'top error']);
      await soon(vi.waitFor(() => expect(next.flushedAfter).toBe(3)));
    });

    it('says so when an app without recovery finds one in its way', async () => {
      const { servers, next, principal, networkTracer } = await orphans();
      const { app } = await servers.start(
        team(() => {}),
        { networkTracer, start: { recovery: false } },
      );
      await app.start(Go.make({}), { contextId, runId: 'later', principal });
      await soon(vi.waitFor(() => expect(next.ended).toContain('top error')));
      expect(next.ended).toContain('part error');
      expect(next.started.get('top')).toEqual(asBefore.top);
      expect(next.started.get('part')).toEqual(asBefore.part);
      expect(next.unknown).toEqual([]);
    });

    it('says that one was cancelled which somebody stops then', async () => {
      const { servers, next, principal, networkTracer } = await orphans();
      const { app } = await servers.start(
        team(() => {}),
        { networkTracer, start: { recovery: false } },
      );
      expect(await soon(app.cancel('top', { principal }))).toBe(true);
      await soon(
        vi.waitFor(() => {
          expect(next.ended).toEqual(expect.arrayContaining(['part cancelled', 'top cancelled']));
        }),
      );
      expect(next.unknown).toEqual([]);
    });

    it('says how one ended that was begun in one that goes on', async () => {
      // The store does not take the end of `part`, which `top` tells of.
      let isSlow = true;
      const store = connectionTo(
        createInMemoryNetworkStore({ durable: true }),
        (name, goOn, args) => {
          const isEnd = name === 'runs.close' && storeCall(name, args).runId === 'part';
          return isSlow && isEnd ? new Promise(() => {}) : goOn();
        },
      );
      const servers = deployment(store);
      const agents = team(() => {});
      const one = await servers.start(agents, {
        dieAt: ({ event }) => (event === 'child.ended' ? 'after' : undefined),
      });
      const principal = { id: 'ada' };
      await one.app.start(Go.make({}), { contextId, runId: 'top', principal });
      await one.dead();
      isSlow = false;
      const next = recorder();
      await servers.start(agents, { networkTracer: next.networkTracer });
      await untilOver(servers, 'top', contextId, 'ada');
      await soon(vi.waitFor(() => expect(next.ended).toHaveLength(2)));
      expect(next.ended.sort()).toEqual(['part ok', 'top ok']);
      expect(next.unknown).toEqual([]);
      expect(next.started.get('part')).toEqual(asBefore.part);
    });
  });
});
