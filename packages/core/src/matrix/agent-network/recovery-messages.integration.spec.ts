import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { eventually } from './fake-clock.spec-helper.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  SECOND,
  storeCall,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { ReplyTarget } from './run-control.js';
import { cancelRequest, eventRequest, type RunRequest } from './run-messages.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';

/**
 * What other processes have sent to a run whose process is gone, before the next one carries it on
 * (`network.start({ recovery })`).
 */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Dig = AgentNetworkEvent.of('dig', S.Struct({}));
const Dug = AgentNetworkEvent.of('dug', S.Struct({}));
const Heard = AgentNetworkEvent.of('heard', S.Struct({ status: S.String }));

/** Notes what its agents do, and stops for good at `at`. */
const until = (at?: string) => {
  const did: string[] = [];
  const work = (step: string): Promise<void> | void => {
    did.push(step);
    return step === at ? new Promise(() => {}) : undefined;
  };
  return { did, work };
};

/** A boss who begins a run for a digger, and somebody who hears what came of it. */
const team = (work: ReturnType<typeof until>['work']) => [
  Agent.of('boss')
    .listensTo([Go])
    .emits([Dig])
    .logic(async ({ start }) => {
      await start(Dig.make({}), { until: Dug, contextId: 'mine' });
      await work('boss');
    }),
  Agent.of('digger')
    .listensTo([Dig])
    .emits([Dug])
    .logic(async ({ emit }) => {
      await work('dig');
      emit(Dug.make({}));
    }),
  Agent.of('ear')
    .listensTo([ChildRunEnded])
    .emits([Heard])
    .logic(async ({ triggerEvent, emit }) => {
      await work('hear');
      emit(Heard.make({ status: triggerEvent.payload.status }));
    }),
];

/** A process that dies while its digger is at work, and another one that has not found out yet. */
const withLost = async (servers: Deployment) => {
  const [a, b] = [until('dig'), until()];
  const first = await servers.start(team(a.work));
  const second = await servers.start(team(b.work));
  await first.app.start(Go.make({}), { contextId, runId: 'r' });
  await eventually(() => expect(a.did).toEqual(['boss', 'dig']));
  await wait(SECOND);
  first.kill();
  const [dig] = await servers.events('mine');
  return { second, did: b.did, inner: dig?.meta.runId as string };
};

describe('a run that was to be cancelled when its process was gone', () => {
  it('ends, with all that was begun in it, and nobody works on it again', async () => {
    const servers = deployment();
    const { second, did, inner } = await withLost(servers);
    expect(await soon(second.app.cancel('r'))).toBe(true);
    expect(await servers.log()).toEqual(['go', 'child.started']);

    await untilOver(servers, 'r');
    expect(did).toEqual([]);
    expect((await servers.events()).slice(2)).toMatchObject([
      { name: 'm4trix:run.cancelled', payload: { reason: 'requested' } },
    ]);
    expect(await servers.record(inner, 'mine')).toMatchObject({
      open: false,
      result: { status: 'cancelled', payload: { reason: 'parent-ended' } },
    });
    await wait(60 * SECOND);
    expect(did).toEqual([]);
    expect(second.warn).not.toHaveBeenCalled();
    expect(second.error).not.toHaveBeenCalled();
  });

  it('ends alone when only that one was: the run it was begun in goes on, and is told', async () => {
    const servers = deployment();
    const { second, did, inner } = await withLost(servers);
    expect(await soon(second.app.cancel(inner))).toBe(true);
    await untilOver(servers, 'r');
    expect(did).toEqual(['hear']);
    expect(await servers.log('mine')).toEqual(['dig', 'run.cancelled']);
    expect(await servers.log()).toEqual([
      ...['go', 'child.started', 'run.recovered', 'child.ended', 'heard', 'run.completed'],
    ]);
    expect((await servers.events()).at(-2)).toMatchObject({ payload: { status: 'cancelled' } });
  });

  it('has the run it was begun in wait until the store has its end', async () => {
    let isDown = false;
    const store = connectionTo(createInMemoryNetworkStore({ durable: true }), (name, goOn) => {
      if (isDown && name === 'runs.close') throw new Error('the store is down');
      return goOn();
    });
    const servers = deployment(store);
    const { second, did, inner } = await withLost(servers);
    await soon(second.app.cancel(inner));
    isDown = true;
    await wait(60 * SECOND);
    expect(did).toEqual([]);
    expect(await servers.log()).toEqual(['go', 'child.started']);
    expect(second.error.mock.calls.map(([line]) => line)).toEqual([
      `[m4trix] could not close run ${inner}:`,
      '[m4trix] could not carry on run r yet, trying again:',
    ]);

    isDown = false;
    await untilOver(servers, 'r');
    expect(did).toEqual(['hear']);
    expect((await servers.events()).at(-2)).toMatchObject({ payload: { status: 'cancelled' } });
  });

  it('stays over when the store fails before the run it was begun in can go on', async () => {
    let isDown = false;
    const store = connectionTo(createInMemoryNetworkStore({ durable: true }), (name, goOn) => {
      if (isDown && name === 'runs.notes') throw new Error('the store is down');
      return goOn();
    });
    const servers = deployment(store);
    const { second, did, inner } = await withLost(servers);
    await soon(second.app.cancel(inner));
    isDown = true;
    await wait(60 * SECOND);
    expect(await servers.record(inner, 'mine')).toMatchObject({ open: false });
    expect(second.error.mock.calls.map(([line]) => line)).toEqual([
      '[m4trix] could not carry on run r yet, trying again:',
    ]);

    // The next try has only what is left.
    isDown = false;
    await untilOver(servers, 'r');
    expect(did).toEqual(['hear']);
    expect(await servers.log('mine')).toEqual(['dig', 'run.cancelled']);
    expect((await servers.events()).at(-2)).toMatchObject({ payload: { status: 'cancelled' } });
  });
});

const MayI = AgentNetworkEvent.of('may-i', S.Struct({}));
const YouMay = AgentNetworkEvent.of('you-may', S.Struct({ by: S.String }));
const Hint = AgentNetworkEvent.of('hint', S.Struct({ about: S.String }));

/** An agent that asks for leave, and one that notes what it is told meanwhile. */
const asking = () => [
  Agent.of('asker')
    .listensTo([Go])
    .emits([MayI, Heard])
    .logic(async ({ ask, emit }) => {
      const { by } = await ask(MayI.make({}), YouMay);
      emit(Heard.make({ status: by }));
    }),
  Agent.of('listener')
    .listensTo([Hint])
    .emits([Heard])
    .logic(async ({ triggerEvent, emit }) => {
      emit(Heard.make({ status: triggerEvent.payload.about }));
    }),
];

/** What a third process has sent to the run, which is gone as well since then. */
const requests = {
  hint: eventRequest({ name: 'hint', payload: { about: 'it' }, channel: 'main', meta: {} }, false),
  answer: eventRequest({ name: 'you-may', payload: { by: 'boss' }, meta: {} }, true),
  cancel: cancelRequest('r', 'requested'),
} satisfies Record<string, RunRequest>;
/** `steer` is a hint as well, which begins a run of its own if no other one takes it. */
type Kind = keyof typeof requests | 'steer';
const heardOf = { hint: ['it'], steer: ['it'], answer: ['boss'], cancel: [] };

async function send(servers: Deployment, kind: Kind, question: ReplyTarget): Promise<void> {
  if (kind === 'steer') {
    const third = await servers.start(asking(), {
      dieAt: ({ name }) => (name === 'runs.send' ? 'after' : undefined),
      start: { recovery: false },
    });
    third.app.start(Hint.make({ about: 'it' }), { contextId, whenBusy: 'steer' }).catch(() => {});
    return third.dead();
  }
  const { key } = (await servers.record('r')) as RunRecord;
  const { correlationId } = question;
  const request = requests[kind];
  const body = kind === 'answer' ? { ...request, meta: { correlationId } } : request;
  await servers.store.runs?.send(key, 'r', { id: 'message', body });
}

const isAcknowledged: (args: readonly unknown[]) => boolean = ([beat]) =>
  ((beat as Parameters<RunLedger['heartbeat']>[0]).acknowledge ?? []).length > 0;
/** When the first process is gone; without `at`, before it got the message. */
const deaths: ReadonlyArray<{
  readonly when: string;
  readonly at?: DieAt;
  readonly of: readonly Kind[];
}> = [
  { when: 'before it got it', of: ['hint', 'steer', 'answer', 'cancel'] },
  {
    when: 'once it has noted who takes it',
    at: ({ name }) => (name === 'runs.note' ? 'after' : undefined),
    of: ['answer'],
  },
  {
    when: 'before it has stored it',
    at: ({ event }) => (event === 'hint' || event === 'you-may' ? 'before' : undefined),
    of: ['hint', 'steer', 'answer'],
  },
  {
    when: 'once it has stored it',
    at: ({ event }) => (event === 'hint' || event === 'you-may' ? 'after' : undefined),
    of: ['hint', 'steer', 'answer'],
  },
  {
    when: 'before the store has heard that it was dealt with',
    at: ({ name, args }) =>
      name === 'runs.heartbeat' && isAcknowledged(args) ? 'before' : undefined,
    of: ['hint', 'steer'],
  },
  {
    when: 'before the store has the end',
    at: ({ event }) => (event === 'run.cancelled' ? 'before' : undefined),
    of: ['cancel'],
  },
  {
    when: 'once the store has the end',
    at: ({ event }) => (event === 'run.cancelled' ? 'after' : undefined),
    of: ['cancel'],
  },
];

describe('what was sent to a run is done once, also when its process is gone', () => {
  for (const { when, at, of } of deaths) {
    it.each(of)(`${when}: %s`, async (kind) => {
      const servers = deployment();
      const { app, ...first } = await servers.start(asking(), { dieAt: at });
      await app.start(Go.make({}), { contextId, runId: 'r' });
      await waitUntil(async () => expect(await servers.log()).toContain('may-i'));
      await wait(SECOND);
      if (!at) first.kill();
      const question = (await servers.events()).find(({ name }) => name === 'may-i')?.meta;
      await send(servers, kind, question as ReplyTarget);
      await first.dead();

      const second = await servers.start(asking());
      const isHint = kind === 'hint' || kind === 'steer';
      if (isHint) {
        // The question is still open.
        await wait(60 * SECOND);
        await soon(second.app.reply(question as ReplyTarget, YouMay.make({ by: 'you' })));
      }
      await untilOver(servers, 'r');

      const log = await servers.events();
      const heard = log.filter(({ name }) => name === 'heard').map(({ payload }) => payload);
      const expected = [...heardOf[kind], ...(isHint ? ['you'] : [])];
      expect(heard).toEqual(expected.map((status) => ({ status })));
      const sent = log.filter(({ name }) => name === 'hint' || name === 'you-may');
      expect(sent).toHaveLength(expected.length);
      expect(new Set(log.map(({ meta }) => meta.runId))).toEqual(new Set(['r']));
      expect(log.at(-1)?.name).toBe(
        kind === 'cancel' ? 'm4trix:run.cancelled' : 'm4trix:run.completed',
      );
      // What the store still has of it, whoever sent it finds in the run.
      const left = await servers.store.runs?.close((await servers.record('r')) as RunRecord);
      expect(left?.filter(({ id }) => !log.some(({ meta }) => meta.eventId === id))).toEqual([]);
      expect(second.error).not.toHaveBeenCalled();
      expect(second.warn).not.toHaveBeenCalled();
    });
  }

  it('ends as cancelled when its process has heard so, and was gone while it was ending it', async () => {
    let isStuck = true;
    const store = connectionTo(createInMemoryNetworkStore({ durable: true }), (name, goOn, args) =>
      isStuck && storeCall(name, args).event === 'heard' ? new Promise(() => {}) : goOn(),
    );
    const servers = deployment(store);
    const first = await servers.start(asking());
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await servers.log()).toContain('may-i'));
    const { key } = (await servers.record('r')) as RunRecord;
    await store.runs?.send(key, 'r', { id: 'one', body: requests.hint });
    await wait(3 * SECOND);
    await store.runs?.send(key, 'r', { id: 'two', body: requests.cancel });
    // Some more signs of life, while the store is still to take what the run has said last.
    await wait(6 * SECOND);
    expect(await servers.record('r')).toMatchObject({ open: true });
    first.kill();
    isStuck = false;

    await servers.start(asking());
    await untilOver(servers, 'r');
    expect((await servers.events()).at(-1)?.name).toBe('m4trix:run.cancelled');
  });
});
