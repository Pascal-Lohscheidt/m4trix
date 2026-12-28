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
import { deployment, untilOver } from './recovery.spec-helper.js';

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
    onRunEnd: async ({ runId }, _error, options) =>
      void ended.push(`${runId} ${options?.status}${options?.goesOnElsewhere ? ' elsewhere' : ''}`),
  };
  return { started, ended, unknown, networkTracer };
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
});
