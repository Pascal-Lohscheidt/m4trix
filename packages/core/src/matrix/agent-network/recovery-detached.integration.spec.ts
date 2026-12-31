import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import { type NetworkRunStart, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import type { RecoveryOptions } from './recovery.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  type ProcessOptions,
  SECOND,
  type StoreCall,
  startWith,
  storeCall,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import { runElsewhere } from './run-control.js';
import type { StoredPrincipal } from './stored-principal.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import type { OpenRun } from './stores/run-ledger.js';

/**
 * A detached run is carried on by itself, and its end is told where it was begun, once, whenever a
 * process dies.
 */

useFakeProcesses();

const Order = AgentNetworkEvent.of('order', S.Struct({}));
const Build = AgentNetworkEvent.of('build', S.Struct({ fails: S.Boolean }));
const Built = AgentNetworkEvent.of('built', S.Struct({ by: S.String }));
const Rang = AgentNetworkEvent.of('rang', S.Struct({ what: S.String }));

const hire = Tool.of({ name: 'hire', description: 'Has something built' })
  .emits([Build])
  .define(async ({ start }) => {
    const build = Build.make({ fails: false });
    await start(build, { until: Built, detached: true, contextId: 'yard' });
    return 'hired';
  });

/** The builder needs a second. */
const shop = (
  by: string,
  {
    fails = false,
    hasBell = true,
    from = 'logic' as 'logic' | 'tool',
    think = async (): Promise<void> => {},
  } = {},
) => [
  Agent.of('clerk')
    .listensTo([Order])
    .emits([Build])
    .tools([hire])
    .logic(async ({ start, tools }) => {
      await think();
      if (from === 'tool') {
        await tools.get(hire).execute({}, { toolCallId: 'call-1' });
        return;
      }
      await start(Build.make({ fails }), { until: Built, detached: true, contextId: 'yard' });
    }),
  Agent.of('builder')
    .listensTo([Build])
    .emits([Built])
    .logic(async ({ triggerEvent, emit }) => {
      await new Promise((resolve) => setTimeout(resolve, SECOND));
      if (triggerEvent.payload.fails) throw new Error('no bricks');
      emit(Built.make({ by }));
    }),
  ...(hasBell
    ? [
        Agent.of('bell')
          .listensTo([ChildRunEnded])
          .emits([Rang])
          .logic(async ({ triggerEvent, emit }) => {
            const { status, result, error } = triggerEvent.payload;
            const by = result && Built.decode(result).payload.by;
            emit(Rang.make({ what: `${status} ${by ?? error?.message}` }));
          }),
      ]
    : []),
];

/** Begins a build, and waits until the run that began it is over. */
async function order(servers: Deployment, options?: ProcessOptions, how = {}) {
  const process = await servers.start(shop('a', how), options);
  const run = await process.app.start(Order.make({}), { contextId });
  await soon(run.outcome());
  await wait(100);
  return process;
}
const buildIn = async (servers: Deployment): Promise<string> =>
  (await servers.events('yard'))[0]?.meta.runId as string;
const started = ['order', 'child.started', 'run.completed'];

describe('a detached run whose process is killed', () => {
  it.each([
    'logic',
    'tool',
  ] as const)('goes on elsewhere, and is told of where it was begun (%s)', async (from) => {
    const servers = deployment();
    const first = await order(servers, undefined, { from });
    first.kill();
    const traced: NetworkRunStart[] = [];
    const onRunStart = (meta: NetworkRunStart) => {
      traced.push(meta);
      return noopNetworkTracer.onRunStart(meta);
    };
    const next = await servers.start(shop('b', { from }), {
      networkTracer: { ...noopNetworkTracer, onRunStart },
    });
    await untilOver(servers, await buildIn(servers), 'yard');
    await wait(SECOND);
    expect(await servers.log('yard')).toEqual(['build', 'run.recovered', 'built', 'run.completed']);
    expect(await servers.log()).toEqual([...started, 'child.ended', 'rang', 'run.completed']);
    expect((await servers.events()).at(-2)?.payload).toEqual({ what: 'completed b' });
    expect(next.warn).not.toHaveBeenCalled();
    expect(next.error).not.toHaveBeenCalled();
    expect(traced[0]?.detachedFrom).toMatchObject({
      ...{ contextId, agentId: 'clerk' },
      ...(from === 'tool' && { tool: { name: 'hire', toolCallId: 'call-1' } }),
    });
  });

  it.each([
    [false, 'completed a'],
    [true, 'failed no bricks'],
  ])(
    'is told of once, at whichever call to the store that was (it fails: %s)',
    async (fails, what) => {
      /** Kills the process at the `n`-th call of its last second. */
      const dying = (n: number, when: 'before' | 'after') => {
        let calls = 0;
        const names: string[] = [];
        const state = { isOn: false, names };
        const dieAt: DieAt = ({ name, event }) => {
          if (!state.isOn || name === 'runs.claim' || name === 'runs.heartbeat') return undefined;
          names.push([name, event].filter(Boolean).join(' '));
          return ++calls === n ? when : undefined;
        };
        return { dieAt, state };
      };
      let isThrough = false;
      const seen: string[] = [];
      for (let n = 1; !isThrough; n++) {
        for (const when of ['before', 'after'] as const) {
          const servers = deployment();
          const { dieAt, state } = dying(n, when);
          const first = await order(servers, { dieAt }, { fails });
          state.isOn = true;
          await wait(2 * SECOND);
          isThrough = !first.isDead();
          if (isThrough) seen.push(...state.names);
          first.kill();
          const next = await servers.start(shop('b', { fails }));
          await wait(60 * SECOND);
          const where = `${when} ${state.names.at(-1)}`;
          expect(
            (await servers.log('yard')).filter((name) => name.startsWith('run.')),
            where,
          ).toEqual([
            ...((await servers.log('yard')).includes('run.recovered') ? ['run.recovered'] : []),
            fails ? 'run.failed' : 'run.completed',
          ]);
          const log = (await servers.log()).filter((name) => name !== 'run.recovered');
          expect(log, where).toEqual([...started, 'child.ended', 'rang', 'run.completed']);
          const rang = (await servers.events()).find(({ name }) => name === 'rang');
          expect([what, 'completed b'], where).toContain((rang?.payload as { what: string }).what);
          expect(next.error.mock.calls.join(), where).not.toContain('store');
          // Nothing is left of it.
          const claim = { owner: 'x', leaseMs: SECOND, network: 'support', limit: 100 };
          await next.app.stop();
          expect(await servers.store.runs?.claim(claim), where).toEqual([]);
          if (isThrough) break;
        }
      }
      expect([...new Set(seen)]).toEqual([
        ...(fails ? [] : ['append built']),
        // What says that it is to be told, and then the end itself.
        ...['runs.open', `runs.close run.${fails ? 'failed' : 'completed'}`],
        ...['runs.get', 'runs.open child.ended', 'runs.close'],
        ...['append rang', ...(fails ? ['runs.close run.completed'] : [])],
      ]);
    },
    60_000,
  );

  it.each([
    'a call',
    'an answer',
  ])('is told of once when %s of the store gets lost', async (what) => {
    let isThrough = false;
    for (let n = 1; !isThrough; n++) {
      const { store, log } = deployment();
      let left = Number.POSITIVE_INFINITY;
      let lost: string | undefined;
      const line = connectionTo(store, async (name, goOn) => {
        const isLost = name !== 'runs.claim' && name !== 'runs.heartbeat' && --left === 0;
        if (isLost) lost = name;
        if (isLost && what === 'a call') throw new Error('the store is down');
        const answer = await goOn();
        if (isLost) throw new Error('the answer got lost');
        return answer;
      });
      const { app, error } = await startWith(line, shop('a'));
      const run = await app.start(Order.make({}), { contextId });
      await soon(run.outcome());
      await wait(100);
      left = n;
      await wait(60 * SECOND);
      isThrough = lost === undefined;
      const where = `${n}: ${lost}`;
      expect(await log('yard'), where).toEqual(['build', 'built', 'run.completed']);
      expect(await log(), where).toEqual([...started, 'child.ended', 'rang', 'run.completed']);
      // The run is over by then: nothing but the log says that this took a second time.
      const isLogged = lost === 'runs.close' && error.mock.calls.length > 0;
      expect(
        error.mock.calls.map(([said]) => said),
        where,
      ).toEqual(isLogged ? [expect.stringContaining('could not close run m4trix:report/')] : []);
      await app.stop();
      // Nothing is left of it.
      const claim = { owner: 'x', leaseMs: SECOND, network: 'support', limit: 100 };
      expect(await store.runs?.claim(claim), where).toEqual([]);
    }
  });

  it('is told of when the store is back, at whichever call that begins to fail', async () => {
    let isThrough = false;
    const fates: string[] = [];
    for (let n = 1; !isThrough; n++) {
      const servers = deployment();
      const dieAt: DieAt = ({ name, event, runId }) =>
        name === 'runs.close' && event === 'run.completed' && runId !== undefined && isBuilding
          ? 'after'
          : undefined;
      let isBuilding = false;
      await order(servers, { dieAt });
      isBuilding = true;
      await untilOver(servers, await buildIn(servers), 'yard');
      let calls = 0;
      let isDown = false;
      let failedFirst: string | undefined;
      const line = connectionTo(servers.store, async (name, goOn) => {
        const isCounted = !isDown && name !== 'runs.claim' && name !== 'runs.heartbeat';
        if (isCounted && ++calls === n) {
          isDown = true;
          failedFirst = name;
        }
        if (isDown) throw new Error('the store is down');
        return goOn();
      });
      const { app } = await startWith(line, shop('b'));
      await wait(60 * SECOND);
      isThrough = !isDown;
      isDown = false;
      calls = Number.NEGATIVE_INFINITY;
      await wait(120 * SECOND);
      const log = (await servers.log()).filter((name) => name !== 'run.recovered');
      const where = `${n}: ${failedFirst}`;
      expect(log.slice(0, 4), where).toEqual([...started, 'child.ended']);
      const last = (await servers.events()).slice(-2).map(({ payload }) => payload);
      if (log.includes('rang')) expect(last[0], where).toEqual({ what: 'completed a' });
      // By then the report has begun, and its run fails like any other that cannot store an event.
      else expect(last[1], where).toMatchObject({ error: { kind: 'store-error' } });
      if (!isThrough) fates.push(`${failedFirst}: ${log.slice(4)}`);
      await app.stop();
      // Nothing is left of it.
      const claim = { owner: 'x', leaseMs: SECOND, network: 'support', limit: 100 };
      expect(await servers.store.runs?.claim(claim), where).toEqual([]);
    }
    const [isTold, isCutOff] = ['rang,run.completed', 'run.failed'];
    expect(fates).toEqual([
      // The answer of the run, whether it was introduced, its record, and that of the run that begins
      // with the report.
      ...[`readRun: ${isTold}`, `readRun: ${isTold}`],
      ...[`runs.get: ${isTold}`, `runs.open: ${isTold}`],
      // What says that it is told is written while the bell begins to ring.
      ...[`runs.close: ${isCutOff}`, `append: ${isCutOff}`],
      `runs.close: ${isTold}`,
    ]);
  }, 60_000);

  it('is told of when the store has begun it, but did not say so before it was away', async () => {
    const servers = deployment();
    let isDown = false;
    const line = connectionTo(servers.store, async (name, goOn, args) => {
      if (isDown) throw new Error('the store is down');
      const answer = await goOn();
      isDown = storeCall(name, args).event === 'build';
      if (isDown) throw new Error('the answer got lost');
      return answer;
    });
    const { app, expectOver } = await startAlone(line);
    const run = await app.start(Order.make({}), { contextId });
    await soon(run.outcome());
    await wait(10 * SECOND);
    isDown = false;
    await wait(120 * SECOND);
    await expectOver(servers);
  });

  it('is told of once when the store begins it only after that', async () => {
    const servers = deployment();
    let arrive = (): void => {};
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const line = connectionTo(servers.store, async (name, goOn, args) => {
      if (storeCall(name, args).event === 'build') await arrived;
      return goOn();
    });
    const { app, expectOver } = await startAlone(line);
    await app.start(Order.make({}), { contextId });
    await waitUntil(async () => expect(await servers.log()).toContain('rang'));
    expect(await servers.log('yard')).toEqual([]);
    arrive();
    await wait(60 * SECOND);
    await expectOver(servers);
  });

  /** A process whose builds fail, as `line` does not store how they begin. */
  async function startAlone(line: AgentNetworkStore) {
    const start = { recovery: false } as const;
    const { app, network, warn } = await startWith(line, shop('a'), { start });
    const expectOver = async (servers: Deployment): Promise<void> => {
      expect(await servers.log('yard')).toEqual(['build', 'run.failed']);
      const log = await servers.log();
      expect(log.slice(-3)).toEqual(['child.ended', 'rang', 'run.completed']);
      expect(log.filter((name) => name === 'child.ended')).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
      expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
      expect(vi.getTimerCount()).toBe(0);
    };
    return { app, expectOver };
  }

  /** A process that has ended a build, and dies before it could tell that. */
  async function endedOnly(servers: Deployment) {
    let isBuilding = false;
    const dieAt: DieAt = ({ name, event }) =>
      isBuilding && name === 'runs.close' && event === 'run.completed' ? 'after' : undefined;
    const process = await order(servers, { dieAt });
    isBuilding = true;
    await process.dead();
  }

  it('is told of by another process when one stops while it takes that over', async () => {
    const servers = deployment();
    await endedOnly(servers);
    let answer = (): void => {};
    const isAnswered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let hasMarker = false;
    const line = connectionTo(servers.store, async (name, goOn) => {
      const result = await goOn();
      if (name === 'runs.claim' && (result as unknown[]).length > 0) {
        hasMarker = true;
        await isAnswered;
      }
      return result;
    });
    const second = await startWith(line, shop('b'));
    await waitUntil(() => expect(hasMarker).toBe(true));
    await soon(second.app.stop());
    answer();
    await wait(SECOND);
    expect(await servers.log()).toEqual(started);
    await servers.start(shop('c'));
    await wait(60 * SECOND);
    expect(await servers.log()).toEqual([...started, 'child.ended', 'rang', 'run.completed']);
    expect(second.error).not.toHaveBeenCalled();
  });

  it.each([
    ['goes on', undefined],
    ['is over', 'run.completed'],
  ])('is told of by the app beside a reader who finds runs of that process while it %s', async (_, last) => {
    const servers = deployment();
    let isBuilding = false;
    const first = await order(servers, {
      dieAt: ({ name, event }) =>
        isBuilding && name === 'runs.close' && event === last ? 'after' : undefined,
    });
    const other = await first.app.start(Build.make({ fails: false }), { contextId: 'other' });
    isBuilding = true;
    if (last) await first.dead();
    else first.kill();
    const second = await servers.start(shop('b'), { start: { recovery: false } });
    // As the stream of a client does when `expose` was given no app.
    const found = runElsewhere(second.network, undefined, {
      runId: other.runId,
      contextId: 'other',
    });
    void found.outcome();
    await wait(120 * SECOND);
    expect(await servers.log()).toEqual([...started, 'child.ended', 'rang', 'run.completed']);
    expect(second.warn).toHaveBeenCalledTimes(last ? 1 : 2);
  });

  it('is not told of again by a process that had tried to, and was silent meanwhile', async () => {
    const servers = deployment();
    let isDown = true;
    const calls: string[] = [];
    const line = connectionTo(servers.store, async (name, goOn, args) => {
      const { event } = storeCall(name, args);
      const isTelling = name === 'runs.open' && event === 'child.ended';
      if (isTelling) calls.push(isDown ? 'fails' : 'works');
      const isSilent = name === 'runs.heartbeat' || name === 'runs.claim';
      if (isDown && (isTelling || isSilent)) throw new Error('the store is down');
      return goOn();
    });
    const first = await startWith(line, shop('a'));
    const run = await first.app.start(Order.make({}), { contextId });
    await soon(run.outcome());
    await waitUntil(() => expect(calls).toContain('fails'));
    await servers.start(shop('b'));
    await wait(60 * SECOND);
    expect(await servers.log()).toEqual([...started, 'child.ended', 'rang', 'run.completed']);
    isDown = false;
    await wait(120 * SECOND);
    expect(calls).not.toContain('works');
    expect(await servers.log()).toEqual([...started, 'child.ended', 'rang', 'run.completed']);
  });

  /**
   * The clerk is at work for some `seconds` after it has begun the build, and may look into its inbox
   * meanwhile. The bell takes a second.
   */
  const busyShop = ({ seconds = 5, looks = false }): ReturnType<typeof shop> => {
    const second = () => new Promise((resolve) => setTimeout(resolve, SECOND));
    const clerk = Agent.of('clerk')
      .listensTo([Order, ChildRunEnded])
      .emits([Build, Rang])
      .logic(async ({ triggerEvent, start, inbox, emit }) => {
        if (triggerEvent.name !== 'order') return;
        const build = Build.make({ fails: false });
        await start(build, { until: Built, detached: true, contextId: 'yard' });
        for (let left = seconds; left > 0; left--) {
          await second();
          const ended = looks ? inbox.take([ChildRunEnded]) : [];
          for (const { payload } of ended) emit(Rang.make({ what: payload.status }));
        }
      });
    const bell = Agent.of('bell')
      .listensTo([ChildRunEnded])
      .emits([Rang])
      .logic(async ({ triggerEvent, emit }) => {
        await second();
        emit(Rang.make({ what: triggerEvent.payload.status }));
      });
    const [, builder] = shop('a');
    return [clerk, builder, ...(looks ? [] : [bell])] as ReturnType<typeof shop>;
  };

  const isTelling = ({ name, event }: StoreCall): boolean =>
    name === 'runs.open' && event === 'child.ended';

  /**
   * A process stands still while it tells the end of the build, and another one takes over meanwhile
   * and dies as well: before it could tell that, or right after. Then the first one goes on.
   * `onAgain` is called whenever that is about to tell a run again what it has already.
   */
  async function stoodStill(
    how: { looks?: boolean; seconds?: number },
    hasOther: boolean,
    onAgain = () => {},
  ) {
    const servers = deployment();
    const lease = { lease: '2 seconds' } as const;
    /** It looks first whether somebody has told it, when a run goes on that it may have to wait for. */
    const isAboutTo = (call: StoreCall): boolean => call.name === 'runs.find' || isTelling(call);
    let isBuilt = false;
    let hasStood = false;
    const first = await servers.start(busyShop(how), {
      ...lease,
      dieAt: (call) => {
        isBuilt ||= call.name === 'runs.close' && call.event === 'run.completed';
        const { idempotencyKey } = call.args[0] as Partial<OpenRun>;
        if (call.name === 'runs.open' && !call.event && idempotencyKey) onAgain();
        const isAtIt = hasOther ? isTelling(call) : isAboutTo(call);
        if (hasStood || !isBuilt || !isAtIt) return undefined;
        hasStood = true;
        return 'before';
      },
    });
    await first.app.start(Order.make({}), { contextId, runId: 'r' });
    // Not for longer than it waits for an answer of its store.
    await waitUntil(() => expect(first.isDead()).toBe(true));
    const second = await servers.start(busyShop(how), {
      ...lease,
      dieAt: (call) => {
        if (hasOther) return isTelling(call) ? 'after' : undefined;
        return isAboutTo(call) ? 'before' : undefined;
      },
    });
    await waitUntil(() => expect(second.isDead()).toBe(true));
    await wait(SECOND);
    first.resume();
    await untilOver(servers, 'r');
    await wait(60 * SECOND);
    const log = await servers.log();
    expect(log.filter((name) => name === 'child.ended')).toHaveLength(1);
    expect(log.filter((name) => name === 'rang')).toHaveLength(1);
    expect(log.at(-1)).toBe('run.completed');
    // Nothing is left to do for anybody.
    await soon(first.app.stop());
    const next = { owner: 'x', leaseMs: SECOND, network: 'support', limit: 9 };
    expect(await servers.store.runs?.claim(next)).toEqual([]);
  }

  it.each([
    ['nobody else has told it', {}, false],
    ['nobody else has told it, and an agent at work asks for it', { looks: true }, false],
    ['nobody else has told it, and it begins a run', { seconds: 0 }, false],
    ['another one has told it', {}, true],
    ['another one has told it, and an agent at work asks for it', { looks: true }, true],
    ['another one has told it, and it began a run', { seconds: 0 }, true],
  ])('is told of once by a process that stood still while it told that, when %s', async (_, how, hasOther) => {
    await stoodStill(how, hasOther);
  });

  it('is told of once when the store does not say that the run has it already', async () => {
    let calls = 0;
    await stoodStill({}, false, () => {
      calls++;
      throw new Error('the store is down');
    });
    expect(calls).toBe(1);
  });

  describe('of a user', () => {
    const ada = { id: 'ada', plan: 'pro' };

    /** A build of `ada` is over, and its process dies before it could tell that. */
    async function openAfter(principal: RecoveryOptions['principal']) {
      const servers = deployment();
      const seen: unknown[] = [];
      const agents = [
        ...shop('a', { hasBell: false }),
        Agent.of('bell')
          .listensTo([ChildRunEnded])
          .logic(async ({ principal }) => void seen.push(principal)),
      ];
      let isBuilding = false;
      const dieAt: DieAt = ({ name, event }) =>
        isBuilding && name === 'runs.close' && event === 'run.completed' ? 'after' : undefined;
      const first = await servers.start(agents, { dieAt });
      const run = await first.app.start(Order.make({}), { contextId, principal: ada });
      await soon(run.outcome());
      isBuilding = true;
      await first.dead();
      const next = await servers.start(agents, { start: { recovery: { principal } } });
      await wait(60 * SECOND);
      return { servers, next, seen, log: () => servers.log(contextId, 'ada') };
    }

    it('is told of for the principal that `recovery.principal` makes of the id', async () => {
      const principal = vi.fn(async (id: string, _: StoredPrincipal) => ({ id, plan: 'pro' }));
      const { seen, log } = await openAfter(principal);
      expect(await log()).toEqual([...started, 'child.ended', 'run.completed']);
      expect(seen).toEqual([ada]);
      expect(principal.mock.calls).toEqual([
        ['ada', { kept: undefined, runId: expect.any(String), contextId: 'yard' }],
      ]);
    });

    it('is told of once `recovery.principal` works again', async () => {
      let isDown = true;
      const { seen, log, next } = await openAfter(async (id) => {
        if (isDown) throw new Error('no database');
        return { id, plan: 'pro' };
      });
      expect(await log()).toEqual(started);
      // Said once, however often it tries.
      expect(next.error.mock.calls).toEqual([
        [expect.stringContaining('recovery.principal'), new Error('no database')],
      ]);
      isDown = false;
      await wait(60 * SECOND);
      expect(await log()).toEqual([...started, 'child.ended', 'run.completed']);
      expect(seen).toEqual([ada]);
    });

    it('is told to nobody when there is no such user any more', async () => {
      const { servers, seen, log, next } = await openAfter(() => undefined);
      expect(await log()).toEqual(started);
      expect(seen).toEqual([]);
      expect(next.warn.mock.calls.flat().join()).toContain('its principal is not known any more');
      // Nothing is left of it.
      await next.app.stop();
      const claim = { owner: 'x', leaseMs: SECOND, network: 'support', limit: 100 };
      expect(await servers.store.runs?.claim(claim)).toEqual([]);
    });
  });

  it('is told of after it was introduced, also when its process had lost the other one meanwhile', async () => {
    const servers = deployment();
    const lease = SECOND;
    let hasDied = false;
    const dieAt: DieAt = ({ name, event }) => {
      if (hasDied || name !== 'runs.open' || event !== 'build') return undefined;
      hasDied = true;
      return 'before';
    };
    // The second time, the clerk takes long to come to the same step again.
    let goOn = (): void => {};
    const thought = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const think = vi.fn(async () => {}).mockImplementationOnce(async () => {});
    think.mockImplementation(() => thought);
    const first = await servers.start(shop('a', { think }), { lease, dieAt });
    first.app.start(Order.make({}), { contextId }).catch(() => {});
    await waitUntil(() => expect(first.isDead()).toBe(true));
    const second = await servers.start(shop('b', { think: () => thought }), { lease });
    await waitUntil(async () => expect(await servers.log()).toHaveLength(2));
    second.kill();

    // It asks the store once more for the run that it was to begin, and gets the other one back.
    first.resume();
    await waitUntil(async () => expect((await servers.log('yard')).at(-1)).toBe('run.completed'));
    expect(think).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await servers.log()).toEqual(['order', 'run.recovered', 'run.recovered']);
    goOn();
    await wait(20 * SECOND);
    expect(await servers.log('yard')).toEqual(['build', 'built', 'run.completed']);
    const log = await servers.log();
    expect(log.slice(3).filter((name) => name !== 'run.completed')).toEqual([
      ...['child.started', 'child.ended', 'rang'],
    ]);
  });

  it('is not told of by a process that had lost the other one, and never got to begin it', async () => {
    const servers = deployment();
    const lease = SECOND;
    let isMute = false;
    let letGo = (): void => {};
    const heard = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const store = connectionTo(servers.store, async (name, goOn, args) => {
      if (storeCall(name, args).event === 'build') {
        isMute = true;
        await heard;
        throw new Error('not now');
      }
      if (isMute && ['runs.heartbeat', 'runs.claim'].includes(name)) throw new Error('not now');
      return goOn();
    });
    const first = await startWith(store, shop('a'), { lease });
    await first.app.start(Order.make({}), { contextId });
    const second = await servers.start(shop('b'), { lease });
    await waitUntil(async () => expect(await servers.log()).toContain('rang'));
    isMute = false;
    await waitUntil(() => expect(first.error.mock.calls.join()).toContain('lost run'));
    letGo();
    await wait(120 * SECOND);
    const log = await servers.log();
    expect(log.filter((name) => ['child.started', 'child.ended', 'rang'].includes(name))).toEqual([
      ...['child.started', 'child.ended', 'rang'],
    ]);
    expect(await servers.log('yard')).toEqual(['build', 'built', 'run.completed']);
    expect(first.warn).not.toHaveBeenCalled();
    expect(second.warn).not.toHaveBeenCalled();
  });

  it('is not told of when no agent listens to that', async () => {
    const servers = deployment();
    const first = await order(servers, undefined, { hasBell: false });
    first.kill();
    const next = await servers.start(shop('b', { hasBell: false }));
    await untilOver(servers, await buildIn(servers), 'yard');
    await wait(SECOND);
    expect(await servers.log()).toEqual(started);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('is told of as failed when it is given to nobody any more', async () => {
    const servers = deployment();
    const start = { recovery: { maxCrashes: 1 } };
    const first = await order(servers, { start });
    first.kill();
    await servers.start(shop('b'), { start });
    await untilOver(servers, await buildIn(servers), 'yard');
    await wait(SECOND);
    const rang = (await servers.events()).find(({ name }) => name === 'rang');
    expect((rang?.payload as { what: string }).what).toContain('1 processes in a row');
  });

  it.each([
    ['is over as soon as nothing is left to do in it', false, ['run.completed']],
    ['is like any other once something else has come into it', true, ['run.failed']],
  ])('the run that its report begins %s', async (_, hasVisitor, end) => {
    const clerk = Agent.of('clerk')
      .listensTo([Order])
      .emits([Build])
      .logic(async ({ start, triggerEvent, complete }) => {
        if (triggerEvent.meta.runId !== 'first') return;
        await start(Build.make({ fails: false }), { detached: true, contextId: 'yard' });
        complete();
      });
    /** Is at work for a second: that is when the process dies. */
    const listener = Agent.of('listener')
      .listensTo([Rang, Order])
      .logic(() => new Promise((resolve) => setTimeout(resolve, SECOND)));
    const agents = [clerk, listener, ...shop('a').slice(1)];
    const options = { endsOn: Built, start: { idleTimeout: 10 * SECOND } };
    const servers = deployment();
    const first = await servers.start(agents, options);
    await first.app.start(Order.make({}), { contextId, runId: 'first' });
    const until = (name: string) =>
      waitUntil(async () => expect((await servers.log()).at(-1)).toBe(name));
    await until('rang');
    if (hasVisitor) {
      const visit = first.app.start(Order.make({}), { contextId, whenBusy: 'steer' });
      await until('order');
      await visit;
    }
    first.kill();
    await servers.start(agents, options);
    await until('run.recovered');
    const recoveredAt = Date.now();
    await until(end[0] as string);
    // Nobody has to wait for longer than its agents need.
    expect(Date.now() - recoveredAt < 5 * SECOND).toBe(!hasVisitor);
    expect(await servers.log()).toEqual([
      ...[...started, 'child.ended', 'rang'],
      ...[...(hasVisitor ? ['order'] : []), 'run.recovered', ...end],
    ]);
  });
});
