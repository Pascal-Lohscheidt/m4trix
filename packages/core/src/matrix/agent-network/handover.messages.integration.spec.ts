import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { Go, untilRunEnds } from './handover.spec-helper.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  deployment,
  SECOND,
  startWith,
  storeCall,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { ReplyTarget } from './run-control.js';
import { eventRequest } from './run-messages.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunRecord } from './stores/run-ledger.js';

/**
 * What another process sends to a run while its own one stops: the next one gets what this one did not
 * do, and nothing is done twice.
 */

useFakeProcesses();

const MayI = AgentNetworkEvent.of('may-i', S.Struct({}));
const YouMay = AgentNetworkEvent.of('you-may', S.Struct({ by: S.String }));
const Hint = AgentNetworkEvent.of('hint', S.Struct({ about: S.String }));
const Heard = AgentNetworkEvent.of('heard', S.Struct({ what: S.String }));

const asking = (slowly = 4 * SECOND) => [
  Agent.of('asker')
    .listensTo([Go])
    .emits([MayI, Heard])
    .logic(async ({ ask, emit }) => {
      const { by } = await ask(MayI.make({}), YouMay);
      emit(Heard.make({ what: by }));
    }),
  Agent.of('listener')
    .listensTo([Hint])
    .emits([Heard])
    .logic(({ triggerEvent, emit }) => emit(Heard.make({ what: triggerEvent.payload.about }))),
  // Its process has the run for as long as this one still leaves.
  Agent.of('slow')
    .listensTo([Go])
    .logic(async ({ signal }) => {
      if (slowly === 0) return;
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      await new Promise((resolve) => setTimeout(resolve, slowly));
    }),
];
/** Nobody leaves slowly in the next process: the run ends there. */
const next = () => asking(0);

type Process = Awaited<ReturnType<Deployment['start']>>;
const kinds = {
  hint: async ({ store, record }: Deployment) => {
    const event = { name: 'hint', payload: { about: 'it' }, channel: 'main', meta: {} };
    const { key } = (await record('r')) as RunRecord;
    return store.runs?.send(key, 'r', { id: 'hint', body: eventRequest(event, false) });
  },
  steer: async (_servers: Deployment, { app }: Process) =>
    (await app.start(Hint.make({ about: 'it' }), { contextId, whenBusy: 'steer' })).runId,
  answer: async (_servers: Deployment, other: Process, question: ReplyTarget) => {
    // Nobody waits for ever: who is told that no ask has taken it says it again.
    while (!(await answer(other, question)));
    return true;
  },
  cancel: (_servers: Deployment, { app }: Process) => app.cancel('r'),
};
type Kind = keyof typeof kinds;
const answer = ({ app }: Process, question: ReplyTarget) =>
  app.reply(question, YouMay.make({ by: 'you' }));

/** What is written takes a while, so that a stop comes in between two steps as well. */
const slowStore = () =>
  connectionTo(createInMemoryNetworkStore({ durable: true }), async (name, goOn) => {
    if (!name.startsWith('read') && name !== 'runs.get' && name !== 'runs.send') {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return goOn();
  });

describe('what is sent to a run is done once, also when its app stops meanwhile', () => {
  // It gets what was sent with a sign of life, which it gives every two seconds.
  const moments = [-1_000, 0, 500, 1_000, 1_500, 1_900, 1_950, 2_000, 2_050, 2_100, 2_200, 3_000];
  for (const kind of Object.keys(kinds) as Kind[]) {
    it.each(moments)(`${kind}, %ims before the app stops`, async (before) => {
      const servers = deployment(slowStore());
      const old = await servers.start(asking());
      await soon(old.app.start(Go.make({}), { contextId, runId: 'r' }));
      await waitUntil(async () => expect(await servers.log()).toContain('may-i'));
      const other = await servers.start(next());
      await wait(SECOND);
      const question = (await servers.events()).find(({ name }) => name === 'may-i')?.meta;
      const send = () => kinds[kind](servers, other, question as ReplyTarget);
      let sent: ReturnType<typeof send> | undefined;
      if (before >= 0) sent = send();
      await wait(Math.abs(before));
      const stopped = old.app.stop();
      if (!sent) {
        await wait(Math.abs(before));
        sent = send();
      }
      await soon(stopped);
      expect(await soon(Promise.resolve(sent))).toEqual(kind === 'steer' ? 'r' : true);
      if (kind === 'hint' || kind === 'steer') {
        await waitUntil(async () => expect(await servers.log()).toContain('heard'));
        expect(await soon(answer(other, question as ReplyTarget))).toBe(true);
      }
      await untilRunEnds(servers);

      const log = await servers.events();
      const isHint = kind === 'hint' || kind === 'steer';
      const heard = log.filter(({ name }) => name === 'heard').map(({ payload }) => payload);
      expect(heard).toEqual(
        kind === 'cancel' ? [] : [...(isHint ? [{ what: 'it' }] : []), { what: 'you' }],
      );
      expect(new Set(log.map(({ meta }) => meta.runId))).toEqual(new Set(['r']));
      const countOf = (of: string) => log.filter(({ name }) => name === of).length;
      expect([countOf('hint'), countOf('you-may')]).toEqual([isHint ? 1 : 0, heard.length ? 1 : 0]);
      expect(log.at(-1)?.name).toBe(
        kind === 'cancel' ? 'm4trix:run.cancelled' : 'm4trix:run.completed',
      );
      for (const { error, warn } of [old, other]) {
        expect(error).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      }
    });
  }
});

it('an answer is not refused by a process that stops before it has read the run', async () => {
  const servers = deployment();
  const old = await servers.start(asking(0));
  await soon(old.app.start(Go.make({}), { contextId, runId: 'r' }));
  await waitUntil(async () => expect(await servers.log()).toContain('may-i'));
  const question = (await servers.events()).find(({ name }) => name === 'may-i')?.meta;
  const other = await servers.start(next(), { start: { recovery: false } });
  await soon(old.app.stop());

  const [reached, goOn] = [createDoor(), createDoor()];
  const isSlow = connectionTo(servers.store, async (name, call, args) => {
    if (storeCall(name, args).event === 'run.recovered') {
      reached.open();
      await goOn.opened;
    }
    return call();
  });
  const second = await startWith(isSlow, next());
  await soon(reached.opened);
  const replied = answer(other, question as ReplyTarget);
  // By then it has the answer, with its sign of life.
  await wait(2.5 * SECOND);
  const stopped = second.app.stop();
  await wait(100);
  goOn.open();
  await soon(stopped);
  await servers.start(next());
  expect(await soon(replied)).toBe(true);
  await untilRunEnds(servers);
  const log = await servers.log();
  expect(log.filter((name) => name === 'you-may' || name === 'heard')).toEqual([
    'you-may',
    'heard',
  ]);
  expect(log.at(-1)).toBe('run.completed');
});
