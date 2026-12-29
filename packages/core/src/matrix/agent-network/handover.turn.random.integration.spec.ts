import { Schema as S } from 'effect';
import { describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { deployment, SECOND, startWith, storeCall, wait } from './recovery.spec-helper.js';
import { ConversationBusyError, NetworkStoppedError, RunIdInUseError } from './run-errors.js';
import type { RunningNetwork } from './running-network.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';

/**
 * Messages come into one conversation while one server after the other is stopped, often right when a
 * message that waits asks the store for its turn. The store is slow at that moment, loses its answer
 * or the question, or never says anything. Who has sent a message sends it again when it hears that
 * it was refused, or nothing at all. In the end each message is there once, and has its answer, but
 * for one whose run a later one has interrupted.
 */

useFakeProcesses();

const Say = AgentNetworkEvent.of('say', S.Struct({ id: S.String }));
const Said = AgentNetworkEvent.of('said', S.Struct({ id: S.String }));

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const policies = ['queue', 'queue', 'interrupt', 'steer', 'steer'] as const;

/** Answers one message after the other. */
const speaker = (random: Random) => [
  Agent.of('speaker')
    .listensTo([Say])
    .emits([Said])
    .concurrency(1)
    .logic(async ({ triggerEvent, emit, signal }) => {
      await sleep(random.oneOf([10, 200, 2_000]));
      if (!signal.aborted) emit(Said.make({ id: triggerEvent.payload.id }));
    }),
];

/** `store` as a process has it that calls `onTurn` when a run that has waited asks for its place. */
function moodyStore(store: AgentNetworkStore, random: Random, onTurn: () => void) {
  /** How often each run that had to wait has asked in vain. With the third time, a run fails. */
  const failures = new Map<string, number>();
  return connectionTo(store, async (name, goOn, args) => {
    const { runId } = storeCall(name, args);
    if (name !== 'runs.open' || runId === undefined) return goOn();
    const failed = failures.get(runId);
    if (failed === undefined) {
      failures.set(runId, 0);
      return goOn();
    }
    if (random.chance(0.4)) onTurn();
    const how = random.oneOf([
      ...(['fast', 'slow', 'slow'] as const),
      ...(failed < 2 ? (['unheard', 'lost', 'silent', 'late'] as const) : []),
    ]);
    if (how !== 'fast' && how !== 'slow') failures.set(runId, failed + 1);
    if (how === 'late') await sleep(15 * SECOND);
    else if (how !== 'fast') await sleep(random.upTo(20) * 100);
    if (how === 'unheard') throw new Error('connection lost');
    const answer = await goOn();
    if (how === 'lost') throw new Error('connection lost');
    if (how === 'silent') await new Promise(() => {});
    await sleep(random.upTo(20) * 100);
    return answer;
  });
}

async function talk(random: Random, count: number) {
  const servers = deployment();
  const apps: RunningNetwork[] = [];
  const stops: Array<Promise<void>> = [];
  let deploys = 1 + random.upTo(4);
  const add = async (): Promise<void> => {
    const { app } = await startWith(
      moodyStore(servers.store, random, () => stop(app)),
      speaker(random),
      { lease: '10 seconds' },
    );
    apps.push(app);
  };
  const stop = (app: RunningNetwork): void => {
    if (deploys === 0 || !apps.includes(app)) return;
    deploys--;
    apps.splice(apps.indexOf(app), 1);
    if (apps.length === 0) void add();
    stops.push(app.stop({ drain: random.oneOf([0, 0, SECOND, 20 * SECOND]) }));
  };
  await add();
  if (random.chance(0.5)) await add();

  const isStored = async (id: string): Promise<boolean> =>
    (await servers.events()).some(
      ({ name, payload }) => name === 'say' && (payload as { id: string }).id === id,
    );
  /** What a page does: it sends the message until a server has it. */
  const send = async (id: string, whenBusy: (typeof policies)[number]): Promise<void> => {
    for (let tries = 0; !(await isStored(id)); tries++) {
      if (tries === 50) throw new Error(`${id} is in no run`);
      const app = apps[random.upTo(apps.length - 1)];
      const outcome = app
        ?.start(Say.make({ id }), { contextId, runId: id, idempotencyKey: id, whenBusy })
        .then((run) => run.outcome());
      const error = await Promise.race([outcome, sleep(10 * SECOND)]).then(
        () => undefined,
        (reason) => reason,
      );
      const isKnown = [ConversationBusyError, NetworkStoppedError, RunIdInUseError].some(
        (Kind) => error instanceof Kind,
      );
      if (error !== undefined && !isKnown) throw error;
      await sleep(SECOND);
    }
  };
  const sent = Array.from({ length: count }, async (_, n) => {
    await sleep(n * 100 + random.upTo(10) * 300);
    await send(`m${n}`, n === 0 ? 'queue' : random.oneOf(policies));
  });
  await soon(Promise.all(sent));
  // For whatever nobody has stopped yet, and what a server that is gone has still on its way.
  await wait(120 * SECOND);
  await soon(Promise.all(stops));
  return servers;
}

const from = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i);

describe('a conversation', () => {
  test.each([
    ...from(1, 60),
    88,
    178,
    310,
  ])('has an answer to each message with deploys (seed %i)', async (seed) => {
    const count = 6;
    const servers = await talk(randomFrom(seed), count);
    const events = await servers.events();
    const idsOf = (wanted: string): string[] =>
      events
        .filter(({ name }) => name === wanted)
        .map(({ payload }) => (payload as { id: string }).id);
    expect(idsOf('say').sort()).toEqual(from(0, count).map((n) => `m${n}`));
    expect(new Set(idsOf('said')).size).toBe(idsOf('said').length);
    const ends = events.filter(({ name }) =>
      /^m4trix:run\.(completed|cancelled|failed)$/.test(name),
    );
    const interrupted = new Set(
      ends
        .filter(({ payload }) => (payload as { reason?: string }).reason === 'interrupted')
        .map(({ meta }) => meta.runId),
    );
    for (const { name, meta, payload } of events) {
      if (name !== 'say' || interrupted.has(meta.runId)) continue;
      expect(idsOf('said')).toContain((payload as { id: string }).id);
    }
    const others = ends.filter(({ meta }) => !interrupted.has(meta.runId));
    expect(others.map(({ name }) => name)).toEqual(others.map(() => 'm4trix:run.completed'));
    expect(ends).toHaveLength(new Set(events.map(({ meta }) => meta.runId)).size);
  });
});
