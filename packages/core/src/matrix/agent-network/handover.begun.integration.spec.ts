import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { timeOf, untilAborted, untilLogged, untilRunEnds } from './handover.spec-helper.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  SECOND,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** Runs that agents have begun, when the app stops in which they go on. */

useFakeProcesses();

const Order = AgentNetworkEvent.of('order', S.Struct({}));
const Build = AgentNetworkEvent.of('build', S.Struct({}));
const Built = AgentNetworkEvent.of('built', S.Struct({ by: S.String }));
const Said = AgentNetworkEvent.of('said', S.Struct({ text: S.String }));

type Site = {
  /** How the clerk has it built, in the conversation `yard`. */
  readonly how: 'run' | 'start' | 'detached' | 'unawaited';
  /** Before the clerk does that. */
  readonly before?: () => Promise<void>;
  readonly build?: (context: { readonly signal: AbortSignal }) => Promise<unknown>;
  readonly ring?: Site['build'];
};
const site = (
  by: string,
  { how, before = async () => {}, build = async () => {}, ring = async () => {} }: Site,
) => [
  Agent.of('clerk')
    .listensTo([Order])
    .emits([Build, Said])
    .logic(async ({ run, start, emit }) => {
      await before();
      const options = { until: Built, contextId: 'yard' };
      if (how === 'run') {
        const built = await run(Build.make({}), options);
        emit(Said.make({ text: `built by ${built.by}, says ${by}` }));
      } else if (how === 'start') {
        const { status } = await (await start(Build.make({}), options)).outcome();
        emit(Said.make({ text: `${status}, says ${by}` }));
      } else if (how === 'detached') {
        await start(Build.make({}), { ...options, detached: true, whenBusy: 'queue' });
      } else {
        emit(Said.make({ text: 'soon' }));
        void start(Build.make({}), { ...options, detached: true }).catch(() => {});
      }
    }),
  Agent.of('builder')
    .listensTo([Build])
    .emits([Built])
    .logic(async (context) => {
      await build(context);
      context.emit(Built.make({ by }));
    }),
  Agent.of('bell')
    .listensTo([ChildRunEnded])
    .emits([Said])
    .logic(async (context) => {
      await ring(context);
      const { status } = context.triggerEvent.payload;
      context.emit(Said.make({ text: `${status}, rings ${by}` }));
    }),
];
const said = async (servers: Deployment): Promise<unknown[]> =>
  (await servers.events())
    .filter(({ name }) => name === 'said')
    .map(({ payload }) => (payload as { text: string }).text);
const order = (server: Awaited<ReturnType<Deployment['start']>>) =>
  server.app.start(Order.make({}), { contextId, runId: 'r' });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('a run that an agent waits for', () => {
  it.each([
    ['run', ['built by new, says new']],
    // Others hear of this one as well.
    ['start', ['completed, says new', 'completed, rings new']],
  ] as const)('goes on in the next process, and is said to begin and end once (%s)', async (how, texts) => {
    const servers = deployment();
    const old = await servers.start(site('old', { how, build: untilAborted }));
    await order(old);
    await untilLogged(servers, ['build'], 'yard');
    await soon(old.app.stop());
    expect(await servers.log()).toEqual(['order', 'child.started']);
    expect(await servers.log('yard')).toEqual(['build']);
    await servers.start(site('new', { how }));
    await untilRunEnds(servers);
    expect(await servers.log('yard')).toEqual(['build', 'run.recovered', 'built', 'run.completed']);
    expect(await servers.log()).toEqual([
      ...['order', 'child.started', 'run.recovered', 'child.ended'],
      ...texts.map(() => 'said'),
      'run.completed',
    ]);
    expect(await said(servers)).toEqual(texts);
    expect(old.error).not.toHaveBeenCalled();
    expect(old.warn).not.toHaveBeenCalled();
  });

  it('is said to have ended also when all that is left of the outer one is its own end', async () => {
    const servers = deployment();
    const hasEnded = createDoor();
    const goOn = createDoor();
    // Nothing is said of its end before everybody has that, and this takes a while.
    const onEventPublish = async ({
      name,
      meta,
    }: {
      name: string;
      meta: { contextId?: string };
    }) => {
      if (name !== 'm4trix:run.completed' || meta.contextId !== 'yard') return;
      hasEnded.open();
      await goOn.opened;
    };
    const old = await servers.start(site('old', { how: 'start' }), {
      networkTracer: { ...noopNetworkTracer, onEventPublish },
      endsOn: Said,
    });
    await order(old);
    await soon(hasEnded.opened);
    const stopped = old.app.stop();
    await wait(100);
    goOn.open();
    await soon(stopped);
    expect(await servers.log()).toEqual(['order', 'child.started', 'said']);
    expect(await servers.log('yard')).toEqual(['build', 'built', 'run.completed']);

    await servers.start(site('new', { how: 'start' }), { endsOn: Said });
    await untilRunEnds(servers);
    const names = ['order', 'child.started', 'said', 'child.ended', 'run.completed'];
    expect(await servers.log()).toEqual(names);
    expect((await servers.events())[3]?.payload).toMatchObject({ status: 'completed' });
  });

  it('is begun in the next process when it had not come to that', async () => {
    const isAsked = createDoor();
    const store = onEachWrite(createInMemoryNetworkStore({ durable: true }), (_event, goOn) =>
      goOn(),
    );
    const servers = deployment(store);
    const before = async (): Promise<void> => {
      isAsked.open();
      // It does not heed its signal, and goes on when it is too late.
      await sleep(2 * SECOND);
    };
    const old = await servers.start(site('old', { how: 'run', before }));
    await order(old);
    await soon(isAsked.opened);
    await soon(old.app.stop());
    expect(await servers.log()).toEqual(['order']);
    expect(await servers.log('yard')).toEqual([]);
    await servers.start(site('new', { how: 'run' }));
    await untilRunEnds(servers);
    expect(await said(servers)).toEqual(['built by new, says new']);
  });
});

describe('a detached run', () => {
  /** The clerk is through with the order, and the builder is at work. */
  const building = async (sites: Partial<Site> = {}) => {
    const servers = deployment();
    const old = await servers.start(
      site('old', { how: 'detached', build: untilAborted, ...sites }),
    );
    const run = await order(old);
    await soon(run.outcome());
    await wait(SECOND);
    return { servers, old };
  };
  const inTheYard = async (servers: Deployment): Promise<void> =>
    waitUntil(async () => expect(await servers.log('yard')).toContain('run.completed'));

  it('goes on in the next process, which tells of its end', async () => {
    const { servers, old } = await building();
    await soon(old.app.stop());
    expect(await servers.log('yard')).toEqual(['build']);
    await servers.start(site('new', { how: 'detached' }));
    await inTheYard(servers);
    await waitUntil(async () => expect(await said(servers)).toEqual(['completed, rings new']));
    expect(await servers.log('yard')).toEqual(['build', 'run.recovered', 'built', 'run.completed']);
    expect((await servers.log()).filter((name) => name === 'child.ended')).toHaveLength(1);
  });

  it.each([
    true,
    false,
  ])('that fails in the next process is logged if no agent is told (one is: %s)', async (isTold) => {
    const staff = (by: string, build: Site['build']) =>
      site(by, { how: 'detached', build }).slice(0, isTold ? 3 : 2);
    const servers = deployment();
    const old = await servers.start(staff('old', untilAborted));
    await order(old);
    await untilLogged(servers, ['build'], 'yard');
    await soon(old.app.stop());
    const failure = new Error('no bricks');
    const next = await servers.start(staff('new', () => Promise.reject(failure)));
    await waitUntil(async () => expect(await servers.log('yard')).toContain('run.failed'));
    await wait(10 * SECOND);
    expect(await said(servers)).toEqual(isTold ? ['failed, rings new'] : []);
    const logged = next.error.mock.calls.map(([, error]) => error);
    expect(logged).toEqual(isTold ? [] : [failure]);
  });

  it('ends in the time to drain, and is told of then', async () => {
    const { servers, old } = await building({ build: () => sleep(4 * SECOND) });
    expect(await servers.log('yard')).toEqual(['build']);
    expect(await timeOf(() => old.app.stop({ drain: '1 minute' }))).toBeLessThan(4 * SECOND);
    expect(await servers.log('yard')).toEqual(['build', 'built', 'run.completed']);
    expect(await said(servers)).toEqual(['completed, rings old']);
    expect((await servers.log()).at(-1)).toBe('run.completed');
    expect(old.warn).not.toHaveBeenCalled();
  });

  it('has its end told by the next process when somebody was still at that', async () => {
    const { servers, old } = await building({ build: async () => {}, ring: untilAborted });
    expect(await servers.log('yard')).toEqual(['build', 'built', 'run.completed']);
    await soon(old.app.stop());
    await servers.start(site('new', { how: 'detached' }));
    await waitUntil(async () => expect(await said(servers)).toEqual(['completed, rings new']));
    await wait(10 * SECOND);
    expect(await said(servers)).toHaveLength(1);
  });

  /** Somebody else is busy in the yard, for eight seconds. */
  const withBusyYard = async () => {
    const servers = deployment();
    const build = () => sleep(8 * SECOND);
    const other = await servers.start(site('other', { how: 'detached', build }));
    await other.app.start(Build.make({}), { contextId: 'yard', runId: 'busy' });
    return servers;
  };
  const builds = async (servers: Deployment): Promise<number> =>
    (await servers.log('yard')).filter((name) => name === 'build').length;

  it.each([
    ['reads how it ended', 1],
    ['looks whether it is known where it was begun', 2],
  ])('has its end told by the next process when the app stops while it %s', async (_, nth) => {
    const servers = deployment();
    const isReport: DieAt = ({ name, event }) =>
      name === 'runs.open' && event === 'child.ended' ? 'before' : undefined;
    const gone = await servers.start(site('gone', { how: 'detached' }), { dieAt: isReport });
    await order(gone);
    await soon(gone.dead());
    // The next one has to find out first what became of the run, which takes a moment.
    const isAsked = createDoor();
    let reads = 0;
    const slowly = connectionTo(servers.store, async (name, goOn) => {
      if (name === 'readRun' && ++reads === nth) {
        isAsked.open();
        await sleep(300);
      }
      return goOn();
    });
    const old = await deployment(slowly).start(
      site('old', { how: 'detached', ring: untilAborted }),
    );
    await soon(isAsked.opened);
    expect(await timeOf(() => old.app.stop())).toBeLessThan(SECOND);
    expect(old.warn).not.toHaveBeenCalled();
    await servers.start(site('new', { how: 'detached' }));
    await waitUntil(async () => expect(await said(servers)).toEqual(['completed, rings new']));
    await wait(10 * SECOND);
    expect(await said(servers)).toHaveLength(1);
  });

  it('that waits for its turn is refused, and that is told where it was begun', async () => {
    const servers = await withBusyYard();
    const old = await servers.start(site('old', { how: 'detached' }));
    const run = await order(old);
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    await soon(old.app.stop());
    expect(old.warn).not.toHaveBeenCalled();
    await waitUntil(async () => expect(await said(servers)).toEqual(['cancelled, rings other']));
    await wait(20 * SECOND);
    expect(await said(servers)).toHaveLength(1);
    expect(await builds(servers)).toBe(1);
  });

  it('that waits for its turn is begun again by its agent, where the run of that goes on', async () => {
    const servers = await withBusyYard();
    const watcher = (watch: Site['build']) =>
      Agent.of('watcher')
        .listensTo([Order])
        .logic((context) => watch?.(context) as Promise<void>);
    const old = await servers.start([...site('old', { how: 'detached' }), watcher(untilAborted)]);
    const run = await order(old);
    await untilLogged(servers, ['order', 'child.started']);
    await soon(old.app.stop());
    await expect(run.outcome()).rejects.toMatchObject({ goesOnElsewhere: true });
    expect(await servers.log()).toEqual(['order', 'child.started']);
    expect(old.error).not.toHaveBeenCalled();
    expect(old.warn).not.toHaveBeenCalled();

    await servers.start([...site('new', { how: 'detached' }), watcher(async () => {})]);
    await untilRunEnds(servers);
    await waitUntil(async () => expect(await said(servers)).toHaveLength(1));
    expect(await said(servers)).toEqual(['completed, rings new']);
    expect(await builds(servers)).toBe(2);
    const names = await servers.log();
    expect(names.filter((name) => name === 'child.started')).toHaveLength(1);
  });

  it('may be begun while the app has time to drain, and goes on in the next process', async () => {
    const isAsked = createDoor();
    const goOn = createDoor();
    const servers = deployment();
    const before = async (): Promise<void> => {
      isAsked.open();
      await goOn.opened;
    };
    const old = await servers.start(site('old', { how: 'detached', before, build: untilAborted }));
    const run = await order(old);
    await soon(isAsked.opened);
    const stopped = old.app.stop({ drain: '10 seconds' });
    await wait(SECOND);
    goOn.open();
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    await soon(stopped);
    expect(await servers.log('yard')).toEqual(['build']);
    await servers.start(site('new', { how: 'detached' }));
    await waitUntil(async () => expect(await said(servers)).toEqual(['completed, rings new']));
  });

  it('is begun in the next process when nobody waited for that, and it came too late', async () => {
    const door = createDoor();
    const reached = createDoor();
    const store = onEachWrite(
      createInMemoryNetworkStore({ durable: true }),
      async (event, goOn) => {
        if (event.name === 'said') {
          reached.open();
          await door.opened;
        }
        return goOn();
      },
    );
    const servers = deployment(store);
    const old = await servers.start(site('old', { how: 'unawaited' }));
    await order(old);
    await soon(reached.opened);
    const stopped = old.app.stop();
    await wait(SECOND);
    door.open();
    await soon(stopped);
    expect(await servers.log()).toEqual(['order', 'said']);
    expect(await servers.log('yard')).toEqual([]);
    await servers.start(site('new', { how: 'unawaited' }));
    await untilRunEnds(servers);
    await inTheYard(servers);
    expect((await said(servers)).filter((text) => text === 'soon')).toHaveLength(1);
  });
});
