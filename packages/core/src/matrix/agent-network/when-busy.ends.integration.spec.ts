import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import type { RunningNetwork } from './running-network.js';
import { createTalk, names, say } from './when-busy.spec-helper.js';

/**
 * A conversation is free again once the run in it is over: when its agents have finished and its end
 * is stored, or when the store has had its time.
 */

const contextId = 'c';
const apps: RunningNetwork[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

const open = async (options?: Parameters<typeof createTalk>[0]) => {
  const talk = createTalk(options);
  const app = await talk.network.start();
  apps.push(app);
  return { ...talk, app };
};

const Write = AgentNetworkEvent.of('write', S.Struct({ text: S.String }));
const Wrote = AgentNetworkEvent.of('wrote', S.Struct({ text: S.String }));

/** Writes until it is stopped, and then what it has so far; `finish` is what it does before that. */
function createWriter(finish: () => Promise<void>) {
  /** What was in the conversation when a run began. */
  const read = new Map<string, string[]>();
  const writer = Agent.of('writer')
    .listensTo([Write])
    .emits([Wrote])
    .logic(async ({ triggerEvent, history, signal, emit }) => {
      const { text } = triggerEvent.payload;
      const { events } = await history.context();
      read.set(
        text,
        events.map(({ name, payload }) => {
          const said = (payload as { text?: string }).text;
          return said === undefined ? name : `${name}: ${said}`;
        }),
      );
      if (text === 'whole') return emit(Wrote.make({ text }));
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      await finish();
      emit(Wrote.make({ text: `half of ${text}` }));
    });
  return { writer, read };
}

describe('a run that interrupts another one', () => {
  test('reads what that said last, after it was cancelled', async () => {
    let goOn = (): void => {};
    const isFinishing = vi.fn();
    const { writer, read } = createWriter(
      () =>
        new Promise((resolve) => {
          isFinishing();
          goOn = resolve;
        }),
    );
    const talk = await open({ agents: [writer] });
    const first = await talk.app.start(Write.make({ text: 'a letter' }), { contextId });
    await vi.waitFor(() => expect(read.size).toBe(1));
    const second = await talk.app.start(Write.make({ text: 'whole' }), {
      contextId,
      whenBusy: 'interrupt',
    });
    await vi.waitFor(() => expect(isFinishing).toHaveBeenCalled());
    // The first one is cancelled, but not over.
    expect(await talk.network.getRunPlaces().inspect()).toEqual({ open: 1, inLine: 1 });
    expect(read.size).toBe(1);
    goOn();

    expect(await first.outcome()).toMatchObject({ payload: { reason: 'interrupted' } });
    expect(await second.outcome()).toMatchObject({ status: 'completed' });
    expect(read.get('whole')).toEqual([
      'write: a letter',
      'wrote: half of a letter',
      'm4trix:run.cancelled',
      'write: whole',
    ]);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });

  test('waits five seconds at most for one that does not stop', async () => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    const { writer, read } = createWriter(() => new Promise(() => {}));
    const talk = await open({ agents: [writer] });
    await talk.app.start(Write.make({ text: 'a letter' }), { contextId });
    await vi.waitFor(() => expect(read.size).toBe(1));
    const askedAt = Date.now();
    const second = await talk.app.start(Write.make({ text: 'whole' }), {
      contextId,
      whenBusy: 'interrupt',
    });
    expect(await letTimePass(second.outcome(), 25)).toMatchObject({ status: 'completed' });
    expect(Date.now() - askedAt).toBeGreaterThanOrEqual(5_000);
    expect(Date.now() - askedAt).toBeLessThan(6_000);
    expect(names(talk.stored).slice(0, 2)).toEqual(['write', 'm4trix:run.cancelled']);
    vi.useRealTimers();
    await talk.expectNothingLeft();
  });
});

describe('a store that does not answer', () => {
  const never = new Promise<void>(() => {});
  const setup = { storeTimeout: '20 millis' } as const;

  test('at the end of a run: the next one has its turn once the store had its time', async () => {
    const talk = await open({
      setup,
      beforeAppend: ({ name, meta }) =>
        name.startsWith('m4trix:run.') && meta.runId === 'r1' ? never : undefined,
    });
    const first = await talk.app.start(say('1'), { contextId, runId: 'r1' });
    const second = await talk.app.start(say('2'), { contextId, runId: 'r2' });
    talk.releaseAll();
    expect(await first.outcome()).toMatchObject({ status: 'completed' });
    expect(await second.outcome()).toMatchObject({ status: 'completed' });
    expect(names(talk.stored)).toEqual(['say', 'said', 'say', 'said', 'm4trix:run.completed']);
    await talk.expectNothingLeft();
  });

  test('at the start of a run, or in the middle of it: so does the one after it', async () => {
    for (const event of ['say', 'said']) {
      const talk = await open({
        setup,
        beforeAppend: ({ name, meta }) =>
          name === event && meta.runId === 'r1' ? never : undefined,
      });
      const first = await talk.app.start(say('1'), { contextId, runId: 'r1' });
      const second = await talk.app.start(say('2'), { contextId, runId: 'r2' });
      talk.releaseAll();
      expect(await first.outcome()).toMatchObject({
        status: 'failed',
        payload: { error: { kind: 'store-error' } },
      });
      expect(await second.outcome()).toMatchObject({ status: 'completed' });
      await talk.expectNothingLeft();
      talk.expectOneAtATime();
    }
  });

  test('when the app stops: it warns of the run at work, and not of the one that waits', async () => {
    const warn = vi.fn();
    let isAsked = false;
    const talk = await open({
      setup: { storeTimeout: Number.POSITIVE_INFINITY, logger: { warn } },
      beforeAppend: ({ name }) => {
        if (name !== 'said') return;
        isAsked = true;
        return never;
      },
    });
    await talk.app.start(say('1'), { contextId, runId: 'r1' });
    const second = await talk.app.start(say('2'), { contextId, runId: 'r2' });
    talk.releaseAll();
    await vi.waitFor(() => expect(isAsked).toBe(true));
    vi.useFakeTimers({ toFake: [...FAKED] });
    const stopped = talk.app.stop();
    // Nobody has to finish in a run that has not begun.
    expect(await second.outcome()).toMatchObject({
      status: 'cancelled',
      payload: { reason: 'shutdown' },
    });
    await letTimePass(stopped, 50);
    expect(warn.mock.calls).toEqual([
      [expect.stringContaining('stopped before the store had answered'), { runIds: ['r1'] }],
    ]);
  });
});
