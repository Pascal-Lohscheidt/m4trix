import { Redacted, Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AssistantMessage, AssistantStep, UserMessage } from '../chat/events.js';
import { ContextFold } from '../context/context-fold.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { letTimePass } from './fake-clock.spec-helper.js';
import { createDoor } from './processes.spec-helper.js';
import type { RunData } from './run-data.js';
import { NetworkStoppedError, RunEndedError, RunIdInUseError } from './run-errors.js';
import type { RunRequest } from './run-messages.js';
import type { StartRunOptions } from './run-options.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { breakableConnection, connectionTo } from './stores/connection.spec-helper.js';
import {
  BEAT,
  changeRuns,
  contextId,
  key,
  MINUTE,
  SECOND,
  shareStore,
  soon,
  startTalk,
  useTalks,
} from './talks.spec-helper.js';
import { collect, names, Said, Say, say } from './when-busy.spec-helper.js';

/**
 * Messages that steer (`whenBusy: 'steer'`), sent to another process than that of the run which goes
 * on in their conversation. They wait in both, and there is one run at most that has each of them.
 */

useTalks();

const steer = (options?: StartRunOptions): StartRunOptions => ({
  contextId,
  whenBusy: 'steer',
  ...options,
});

type Shared = ReturnType<typeof shareStore>;
type Process = Awaited<ReturnType<typeof startTalk>>;

/** What is stored of the conversation: each event with its text, by the run it is in. */
const logOf = async ({ inner }: Shared): Promise<string[]> => {
  const { events } = await inner.readContext(key);
  const runs = [...new Set(events.map(({ meta }) => meta.runId))];
  return events.map(({ name, payload, meta }) => {
    const { text } = payload as { text?: string };
    return `${runs.indexOf(meta.runId)} ${text === undefined ? name.replace('m4trix:', '') : `${name} ${text}`}`;
  });
};

/** Two processes. In the first one a run goes on, whose agent works on `1`. */
async function twoProcesses(
  options: Parameters<typeof startTalk>[1] = {},
  wrap: (store: AgentNetworkStore) => AgentNetworkStore = (it) => it,
) {
  const shared = shareStore();
  const line = breakableConnection(wrap(shared.inner));
  const one = await startTalk(shared, options);
  const other = await startTalk({ store: line.store }, options);
  const run = await one.app.start(say('1'), { contextId });
  return { shared, one, other, run, line };
}

/** The texts of the messages that wait in the conversation, as far as the process knows. */
const waitingIn = ({ network }: Process): string[] =>
  network
    .getRunPlaces()
    .waitingIn(key)
    .map(({ payload }) => (payload as { text: string }).text);
const until = (check: () => void | Promise<void>): Promise<void> => soon(vi.waitFor(check));

const oneRun = ['0 say 1', '0 said 1', '0 say 2', '0 said 2', '0 run.completed'];
const twoRuns = [
  '0 say 1',
  '0 said 1',
  '0 run.completed',
  '1 say 2',
  '1 said 2',
  '1 run.completed',
];

const Note = AgentNetworkEvent.of('note', S.Struct({ text: S.String }));
/** Always has time. */
const listener = Agent.of('listener')
  .listensTo([Note])
  .logic(() => {});

/** Nothing is left in any of them: no run, and nobody in line. */
async function expectNothingLeft(...processes: Process[]): Promise<void> {
  for (const process of processes) await soon(process.expectNothingLeft());
}

describe('a message that steers, sent to another process than that of the run', () => {
  it('goes into the run as soon as the agent there has time for it', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    expect(await logOf(shared)).toEqual(['0 say 1']);

    one.release('1');
    const handle = await soon(steering);
    expect(handle).toMatchObject({ runId: run.runId, contextId, duplicate: false });
    one.release('2');
    expect((await soon(handle.outcome())).status).toBe('completed');
    expect(names(await soon(collect(handle.events())))).toEqual([
      ...['say', 'said', 'm4trix:run.completed'],
    ]);
    expect(await logOf(shared)).toEqual(oneRun);
    expect([one.heard, other.heard]).toEqual([['1', '2'], []]);
    // One run began and ended, whatever else there was to be one.
    expect(one.traced).toEqual({ begun: [run.runId], ended: [run.runId] });
    expect(other.traced).toEqual({ begun: [], ended: [] });
    await expectNothingLeft(one, other);
  });

  it('is taken by an agent at work that looks into its inbox', async () => {
    const reader = Agent.of('reader')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, emit }) => {
        let { text } = triggerEvent.payload;
        while (!inbox.has([Say])) await new Promise((resolve) => setTimeout(resolve, 100));
        for (const { payload } of inbox.take([Say])) text += payload.text;
        emit(Said.make({ text }));
      });
    const { shared, other, run } = await twoProcesses({ hasSpeaker: false, agents: [reader] });
    const handle = await soon(other.app.start(say('2'), steer()));
    expect(handle.runId).toBe(run.runId);
    await soon(handle.outcome());
    expect(await logOf(shared)).toEqual(['0 say 1', '0 say 2', '0 said 12', '0 run.completed']);
  });

  it('keeps its place among those that were sent with it', async () => {
    const { shared, one, other } = await twoProcesses();
    const texts = ['2', '3', '4'];
    const steering = texts.map((text) => other.app.start(say(text), steer()));
    await until(() => expect(waitingIn(one)).toEqual(texts));
    one.releaseAll();
    await soon(Promise.all(steering));
    await expectNothingLeft(one, other);
    const said = (await logOf(shared)).filter((it) => it.includes(' say '));
    expect(said).toEqual(['1', ...texts].map((text) => `0 say ${text}`));
    expect([one.heard, other.heard]).toEqual([['1', ...texts], []]);
  });

  it('answers `app.run` with what that run says', async () => {
    const { one, other } = await twoProcesses();
    const answer = other.app.run(say('2'), { ...steer(), until: Said });
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    one.releaseAll();
    expect(await soon(answer)).toMatchObject({ text: '2' });
    await expectNothingLeft(one, other);
  });

  it('has `app.run` reject when that run ends without an answer', async () => {
    const { one, other, run } = await twoProcesses();
    const answer = other.app.run(say('2'), { ...steer(), until: Said }).catch((error) => error);
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    one.release('1');
    await until(() => expect(one.heard).toEqual(['1', '2']));
    await soon(run.cancel());
    const error = await soon(answer);
    expect(error).toBeInstanceOf(RunEndedError);
    expect(error).toMatchObject({ runId: run.runId, outcome: { status: 'cancelled' } });
  });

  it('has `app.run` stop waiting when that is given up, and that run goes on', async () => {
    const { one, other, run } = await twoProcesses();
    const abort = new AbortController();
    const answer = other.app.run(say('2'), { ...steer(), until: Said, signal: abort.signal });
    const failure = answer.catch((error: unknown) => error);
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    one.release('1');
    await letTimePass(
      vi.waitFor(() => expect(one.heard).toEqual(['1', '2']), { interval: 1 }),
      1,
    );
    // Its own process has not heard of that yet.
    expect(waitingIn(other)).toEqual(['2']);
    abort.abort();
    expect(await soon(failure)).toMatchObject({ name: 'AbortError' });
    one.release('2');
    expect((await soon(run.outcome())).status).toBe('completed');
    await expectNothingLeft(one, other);
  });

  it('is sent once, however long it waits, and asks the store little', async () => {
    const calls: Record<string, number> = {};
    const count = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, (call, goOn) => {
        calls[call] = (calls[call] ?? 0) + 1;
        return goOn();
      });
    // Without what looks for runs that nobody has.
    const { one, other } = await twoProcesses({ start: { recovery: false } }, count);
    const steering = ['2', '3', '4'].map((text) => other.app.start(say(text), steer()));
    await until(() => expect(waitingIn(one)).toEqual(['2', '3', '4']));
    const before = { ...calls };
    await vi.advanceTimersByTimeAsync(MINUTE);
    const during = Object.entries(calls)
      .map(([call, times]) => [call, times - (before[call] ?? 0)] as const)
      .filter(([, times]) => times > 0);
    // The first in line asks for its turn with each beat. What is new there is asked once a second.
    expect(during.map(([call]) => call).sort()).toEqual(['readEnds', 'runs.open']);
    for (const [call, times] of during) {
      expect(times, call).toBeLessThanOrEqual(call === 'runs.open' ? MINUTE / BEAT : 62);
    }
    one.releaseAll();
    await soon(Promise.all(steering));
    await expectNothingLeft(one, other);
    // Nor is there anything to take back.
    expect(calls['runs.send']).toBe(3);
  });

  it('does not wait for one before it that the run has no time for', async () => {
    const { shared, one, other, run } = await twoProcesses({ agents: [listener] });
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    const sent = Date.now();
    const handle = await soon(other.app.start(Note.make({ text: 'n' }), steer()));
    expect(handle.runId).toBe(run.runId);
    expect(Date.now() - sent).toBeLessThanOrEqual(2 * BEAT);
    expect([waitingIn(one), waitingIn(other)]).toEqual([['2'], ['2']]);
    one.releaseAll();
    await soon(steering);
    await expectNothingLeft(one, other);
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 note n', '0 said 1', '0 say 2', '0 said 2', '0 run.completed'],
    ]);
  });

  it('is sent again when the store did not take it', async () => {
    let calls = 0;
    const failOnce = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, (call, goOn) => {
        if (call === 'runs.send' && calls++ === 0) return Promise.reject(new Error('no'));
        return goOn();
      });
    const { one, other, run } = await twoProcesses({}, failOnce);
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    one.releaseAll();
    expect((await soon(steering)).runId).toBe(run.runId);
  });

  it('begins a run here when the other one is over before', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const steering = other.app.start(say('2'), steer());
    await vi.waitFor(() => expect(waitingIn(other)).toEqual(['2']));
    one.release('1');
    await letTimePass(run.outcome());
    const handle = await soon(steering);
    expect(handle.runId).not.toBe(run.runId);
    other.release('2');
    expect((await soon(handle.outcome())).status).toBe('completed');
    expect(await logOf(shared)).toEqual(twoRuns);
    expect([one.heard, other.heard]).toEqual([['1'], ['2']]);
    await expectNothingLeft(one, other);
  });

  it('begins a run here when that one is cancelled, although it was there', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    await soon(run.cancel());
    const handle = await soon(steering);
    other.release('2');
    await soon(handle.outcome());
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.cancelled', '1 say 2', '1 said 2', '1 run.completed'],
    ]);
    expect([one.heard, other.heard]).toEqual([['1'], ['2']]);
    await expectNothingLeft(one, other);
  });

  it('waits where it was sent when there is a secret in it', async () => {
    const Tell = AgentNetworkEvent.of('tell', S.Struct({ secret: S.Redacted(S.String) }), {
      transient: true,
    });
    const got: string[] = [];
    const listener = Agent.of('listener')
      .listensTo([Tell])
      .logic(({ triggerEvent }) => {
        got.push(Redacted.value(triggerEvent.payload.secret));
      });
    const { one, other, run } = await twoProcesses({ agents: [listener] });
    const steering = other.app.start(Tell.make({ secret: Redacted.make('s3cret') }), steer());
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(waitingIn(one)).toEqual([]);
    one.release('1');
    expect((await soon(steering)).runId).not.toBe(run.runId);
    await expectNothingLeft(one, other);
    expect(got).toEqual(['s3cret']);
  });

  it('is not sent any more when a run in its own process takes it at that moment', async () => {
    const reader = Agent.of('reader')
      .listensTo([Say])
      .logic(async ({ triggerEvent, inbox, signal }) => {
        if (triggerEvent.payload.text !== 'beside') return;
        while (!signal.aborted && inbox.take([Say]).length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      });
    let sayNow = (): void => {};
    const mayBeSaid = new Promise<void>((resolve) => {
      sayNow = resolve;
    });
    let ask = (): void => {};
    const asked = new Promise<void>((resolve) => {
      ask = resolve;
    });
    let isAsked = false;
    /** Slow to say what is new in the conversation: that is asked first before a message is sent. */
    const slow = (store: AgentNetworkStore): AgentNetworkStore => ({
      ...store,
      readContext: async (...args) => {
        if (!isAsked) {
          isAsked = true;
          ask();
          await mayBeSaid;
        }
        return store.readContext(...args);
      },
    });
    const { shared, one, other, run } = await twoProcesses({ agents: [reader] }, slow);
    const steering = other.app.start(say('2'), steer());
    await letTimePass(asked, 1);
    const parallel = { contextId, whenBusy: 'parallel' } as const;
    const beside = await letTimePass(other.app.start(say('beside'), parallel), 1);
    expect((await letTimePass(steering, 1)).runId).toBe(beside.runId);
    sayNow();
    await vi.advanceTimersByTimeAsync(3 * BEAT);
    expect(waitingIn(one)).toEqual([]);
    one.releaseAll();
    other.releaseAll();
    await soon(run.outcome());
    await expectNothingLeft(one, other);
    expect(one.heard).toEqual(['1']);
    expect((await logOf(shared)).filter((it) => it.endsWith('say 2'))).toEqual(['1 say 2']);
  });
});

describe('a message that steers elsewhere, begun with an id or a key', () => {
  it.each([
    { runId: 'mine' },
    { idempotencyKey: 'once' },
  ])('is known by it afterwards: %o', async (names) => {
    const { shared, one, other, run } = await twoProcesses();
    const steering = other.app.start(say('2'), steer(names));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    one.releaseAll();
    expect((await soon(steering)).runId).toBe(run.runId);
    for (const { app } of [one, other, await startTalk(shared)]) {
      const again = app.start(say('2'), steer(names));
      if ('runId' in names) await expect(soon(again)).rejects.toThrow(RunIdInUseError);
      else expect(await soon(again)).toMatchObject({ runId: run.runId, duplicate: true });
    }
    expect(await logOf(shared)).toEqual(oneRun);
  });

  it('is there once when it is sent to both processes with one key', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const names = { idempotencyKey: 'once' };
    const both = [other, one].map(({ app }) => app.start(say('2'), steer(names)));
    await vi.advanceTimersByTimeAsync(3 * BEAT);
    one.releaseAll();
    for (const handle of await soon(Promise.all(both))) expect(handle.runId).toBe(run.runId);
    await expectNothingLeft(one, other);
    expect(await logOf(shared)).toEqual(oneRun);
  });

  it('is not given to the run that began with it, when both processes got it with one key', async () => {
    const got: string[] = [];
    const reader = Agent.of('reader')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, emit, signal }) => {
        const { text } = triggerEvent.payload;
        got.push(text);
        for (let n = 0; n < 10 && !signal.aborted; n++) {
          await new Promise((resolve) => setTimeout(resolve, BEAT / 2));
          if (text !== '1') got.push(...inbox.take([Say]).map(({ payload }) => payload.text));
        }
        if (!signal.aborted) emit(Said.make({ text }));
      });
    const { shared, one, other, run } = await twoProcesses({ hasSpeaker: false, agents: [reader] });
    const names = { idempotencyKey: 'once' };
    const both = [one, other].map(({ app }) => app.start(say('2'), steer(names)));
    await letTimePass(vi.advanceTimersByTimeAsync(2 * BEAT), 100);
    await soon(run.cancel());
    const [first, second] = await soon(Promise.all(both));
    expect(second?.runId).toBe(first?.runId);
    await expectNothingLeft(one, other);
    expect(got).toEqual(['1', '2']);
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.cancelled', '1 say 2', '1 said 2', '1 run.completed'],
    ]);
  });

  it('is followed from there on by who sends it again, where the run has only waited', async () => {
    const { one, other, run } = await twoProcesses();
    const first = other.app.start(say('2'), steer({ runId: 'mine' }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    await soon(run.cancel());
    await letTimePass(first, 1);
    const names = { idempotencyKey: 'once' };
    const second = other.app.start(say('3'), steer(names));
    other.release('2');
    expect((await letTimePass(second, 1)).runId).toBe('mine');
    // This process does not know yet that the run has begun.
    expect(waitingIn(one)).toEqual(['2']);
    const again = await letTimePass(one.app.start(say('3'), steer(names)), 1);
    expect(again).toMatchObject({ runId: 'mine', duplicate: true });
    other.release('3');
    const texts = (await soon(collect(again.events()))).map(
      ({ payload }) => (payload as { text?: string }).text,
    );
    expect(texts).toEqual(['3', '3', undefined]);
    await expectNothingLeft(one, other);
  });
});

describe('a message that steers elsewhere, when one of the processes is gone', () => {
  it('begins a run in the process of the run, when that of the message is gone', async () => {
    const { shared, one, other, run, line } = await twoProcesses();
    other.app.start(say('2'), steer()).catch(() => {});
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    line.cut();
    await soon(run.cancel());
    // It was theirs to begin one, and they have had the time for it.
    const since = Date.now();
    await until(() => expect(one.heard).toEqual(['1', '2']));
    expect(Date.now() - since).toBeGreaterThan(2 * BEAT);
    one.release('2');
    await expectNothingLeft(one);
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.cancelled', '1 say 2', '1 said 2', '1 run.completed'],
    ]);
  });

  it('goes into the run all the same, when that of the message is gone', async () => {
    const { shared, one, other, line } = await twoProcesses();
    other.app.start(say('2'), steer()).catch(() => {});
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    line.cut();
    one.releaseAll();
    await expectNothingLeft(one);
    expect(await logOf(shared)).toEqual(oneRun);
  });

  it('is found by who ends the run, when both are gone', async () => {
    const sent: unknown[] = [];
    const shared = shareStore(
      changeRuns(({ send }) => ({
        send: async (...message) => {
          sent.push(message);
          return send(...message);
        },
      })),
    );
    const lines = [breakableConnection(shared.store), breakableConnection(shared.store)] as const;
    const [one, other] = [await startTalk(lines[0]), await startTalk(lines[1])];
    await one.app.start(say('1'), { contextId });
    other.app.start(say('2'), steer()).catch(() => {});
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // Before the first one has heard of it.
    for (const line of lines) line.cut();
    expect(waitingIn(one)).toEqual([]);
    shared.letLeasesEnd();
    const third = await startTalk(shared, { start: { recovery: false } });
    await soon(third.app.start(say('3'), { contextId }));
    await until(() => expect(waitingIn(third)).toEqual(['2']));
    third.releaseAll();
    await expectNothingLeft(third);
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.failed'],
      ...['1 say 3', '1 said 3', '1 say 2', '1 said 2', '1 run.completed'],
    ]);
  });

  it('goes on where it waits as well when the process that has begun its run is gone', async () => {
    let isSlow = false;
    const shared = shareStore((store) =>
      connectionTo(store, async (name, goOn) => {
        if (isSlow && name === 'runs.open') await new Promise((go) => setTimeout(go, 5 * SECOND));
        return goOn();
      }),
    );
    const line = breakableConnection(shared.inner);
    const one = await startTalk(shared);
    const other = await startTalk(line);
    const run = await one.app.start(say('1'), { contextId });
    const next = one.app.start(say('3'), { contextId });
    await until(() => expect(waitingIn(one)).toEqual(['3']));
    other.app.start(say('2'), steer()).catch(() => {});
    await until(() => expect(waitingIn(one)).toEqual(['3', '2']));
    isSlow = true;
    await soon(run.cancel());
    await until(() => expect(other.heard).toEqual(['2']));
    line.cut();
    isSlow = false;
    // The first one in line there only waits for the run that it was to begin itself.
    await soon(vi.waitFor(() => expect(one.heard).toEqual(['1', '2']), { timeout: 2 * MINUTE }));
    one.releaseAll();
    await soon((await soon(next)).outcome());
    await expectNothingLeft(one);
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.cancelled'],
      ...['1 say 2', '1 run.recovered', '1 said 2', '1 run.completed'],
      ...['2 say 3', '2 said 3', '2 run.completed'],
    ]);
  });

  it('begins one run when the process of the message comes back too late', async () => {
    const { shared, one, other, run, line } = await twoProcesses();
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    // Its call that asks for its turn fails, but not yet when the store answers again.
    line.cut();
    const since = Date.now();
    await letTimePass(run.cancel(), 10);
    await letTimePass(
      vi.waitFor(() => expect(one.heard).toEqual(['1', '2']), { interval: 10, timeout: MINUTE }),
      10,
    );
    line.mend();
    expect(Date.now() - since).toBeLessThan(10 * SECOND);
    one.release('2');
    // It is the run that this one was to begin, and is no other one for who began it.
    const handle = await soon(steering);
    expect(handle.duplicate).toBe(false);
    expect((await soon(handle.outcome())).status).toBe('completed');
    expect(names(await soon(collect(handle.events())))).toEqual([
      ...['m4trix:run.queued', 'say', 'said', 'm4trix:run.completed'],
    ]);
    const { events } = await shared.inner.readContext(key);
    expect(events.at(-1)?.meta.runId).toBe(handle.runId);
    expect(events).toHaveLength(5);
    expect(other.heard).toEqual([]);
    await expectNothingLeft(one, other);
  });
});

const cancelledWith = (reason: string) => ({ status: 'cancelled', payload: { reason } });
const oneOnly = ['0 say 1', '0 said 1', '0 run.completed'];

describe('a message that steers elsewhere, and is cancelled while it waits', () => {
  /** The message `2` waits in both processes, with the id `mine` for a run. */
  async function waiting(options?: StartRunOptions) {
    const processes = await twoProcesses();
    const { one, other } = processes;
    const steering = other.app.start(say('2'), steer({ runId: 'mine', ...options }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    return { ...processes, steering };
  }

  /** Nobody has it, however long that is. */
  async function expectNothingOfIt({
    shared,
    one,
    other,
    run,
  }: Awaited<ReturnType<typeof waiting>>) {
    await until(() => expect([waitingIn(one), waitingIn(other)]).toEqual([[], []]));
    one.releaseAll();
    other.releaseAll();
    expect((await soon(run.outcome())).status).toBe('completed');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await logOf(shared)).toEqual(oneOnly);
    await expectNothingLeft(one, other);
  }

  /** A store that takes its time to put a message into a run: until the test says `stored()`. */
  function slowToTake() {
    let stored = (): void => {};
    const isStored = new Promise<void>((resolve) => {
      stored = resolve;
    });
    const slow = changeRuns(({ open }) => ({
      open: async (run) => {
        if (run.parent) await isStored;
        return open(run);
      },
    }));
    return { slow, stored: () => stored() };
  }

  it('begins nothing any more in either process', async () => {
    const abort = new AbortController();
    const all = await waiting({ signal: abort.signal });
    abort.abort();
    const handle = await soon(all.steering);
    expect(handle).toMatchObject({ runId: 'mine', duplicate: false });
    expect(await soon(handle.outcome())).toEqual(cancelledWith('client-abort'));
    await expectNothingOfIt(all);
  });

  it('is cancelled by its id in the process it was sent from', async () => {
    const all = await waiting();
    expect(await soon(all.other.app.cancel('mine'))).toBe(true);
    expect(await soon((await soon(all.steering)).outcome())).toEqual(cancelledWith('requested'));
    await expectNothingOfIt(all);
  });

  it('is cancelled by its id in the process of the run', async () => {
    const all = await waiting();
    expect(await soon(all.one.app.cancel('mine'))).toBe(true);
    expect(await soon((await soon(all.steering)).outcome())).toEqual(cancelledWith('requested'));
    await expectNothingOfIt(all);
  });

  for (const after of [0, 1_000, 1_900]) {
    describe(`cancelled ${after}ms after it was sent, before the process of the run has it`, () => {
      const sentAndCancelled = async () => {
        const { one, other, ...rest } = await twoProcesses();
        const steering = other.app.start(say('2'), steer({ runId: 'mine' }));
        await vi.waitFor(() => expect(waitingIn(other)).toEqual(['2']));
        await vi.advanceTimersByTimeAsync(after);
        expect(waitingIn(one)).toEqual([]);
        return { one, other, ...rest, steering };
      };

      it('is not begun there, and who cancels it hears that soon', async () => {
        const all = await sentAndCancelled();
        const since = Date.now();
        expect(await soon(all.other.app.cancel('mine'))).toBe(true);
        expect(Date.now() - since).toBeLessThanOrEqual(2 * BEAT);
        expect(await soon((await soon(all.steering)).outcome())).toEqual(
          cancelledWith('requested'),
        );
        await expectNothingOfIt(all);
      });

      it('is not begun when the run is cancelled with it either', async () => {
        const { shared, one, other, run, steering } = await sentAndCancelled();
        const cancelling = Promise.all([other.app.cancel('mine'), other.app.cancel(run.runId)]);
        expect(await soon(cancelling)).toEqual([true, true]);
        expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(await logOf(shared)).toEqual(['0 say 1', '0 run.cancelled']);
        expect([one.heard, other.heard]).toEqual([['1'], []]);
        await expectNothingLeft(one, other);
      });
    });
  }

  it('is cancelled there as well when the store was still to take it', async () => {
    let isFirst = true;
    const slow = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, async (call, goOn) => {
        if (call === 'runs.send' && isFirst) {
          isFirst = false;
          await new Promise((resolve) => setTimeout(resolve, SECOND));
        }
        return goOn();
      });
    const all = await twoProcesses({}, slow);
    const steering = all.other.app.start(say('2'), steer({ runId: 'mine' }));
    await vi.waitFor(() => expect(isFirst).toBe(false));
    const since = Date.now();
    expect(await soon(all.other.app.cancel('mine'))).toBe(true);
    expect(Date.now() - since).toBeLessThanOrEqual(2 * BEAT + SECOND);
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
    await expectNothingOfIt({ ...all, steering });
  });

  it('gives way to what interrupts the run, wherever that is sent', async () => {
    const shared = shareStore();
    const [one, other] = [await startTalk(shared), await startTalk(shared)];
    const run = await one.app.start(say('1'), { contextId });
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    const next = await soon(one.app.start(say('3'), { contextId, whenBusy: 'interrupt' }));
    one.release('3');
    expect(await soon(run.outcome())).toEqual(cancelledWith('interrupted'));
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('interrupted'));
    expect((await soon(next.outcome())).status).toBe('completed');
    await expectNothingLeft(one, other);
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.cancelled', '1 say 2', '1 run.cancelled'],
      ...['2 say 3', '2 said 3', '2 run.completed'],
    ]);
    expect([one.heard, other.heard]).toEqual([['1', '3'], []]);
  });

  it('is not cancelled when the run has it by then, and that goes on', async () => {
    const { one, other, run, steering } = await waiting();
    one.release('1');
    const isTaken = vi.waitFor(() => expect(one.heard).toEqual(['1', '2']), { interval: 1 });
    await letTimePass(isTaken, 1);
    // The process it was sent from has not heard of that yet.
    expect(waitingIn(other)).toEqual(['2']);
    expect(await soon(other.app.cancel('mine'))).toBe(false);
    one.release('2');
    const handle = await soon(steering);
    expect(handle.runId).toBe(run.runId);
    expect((await soon(handle.outcome())).status).toBe('completed');
    await expectNothingLeft(one, other);
  });

  it('is in no run when it is cancelled before the store has it in one, and that goes on', async () => {
    const { slow, stored } = slowToTake();
    const shared = shareStore();
    const one = await startTalk({ store: slow(shared.inner) });
    const other = await startTalk(shared);
    const run = await one.app.start(say('1'), { contextId });
    const steering = other.app.start(say('2'), steer({ runId: 'mine' }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    one.releaseAll();
    await vi.advanceTimersByTimeAsync(100);
    expect(await soon(other.app.cancel('mine'))).toBe(true);
    stored();
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
    expect((await soon(run.outcome())).status).toBe('completed');
    await expectNothingLeft(one, other);
    expect(await logOf(shared)).toEqual(oneOnly);
    expect(one.heard).toEqual(['1']);
    expect(one.error).not.toHaveBeenCalled();
  });

  it('is cancelled when an agent took it from its inbox before the store had it in the run', async () => {
    const { slow, stored } = slowToTake();
    const taken: string[] = [];
    const Heard = ContextFold.of('heard', { state: S.Array(S.String) })
      .initial(() => [])
      .on(Say, (texts, { payload }) => [...texts, payload.text]);
    const reader = Agent.of('reader')
      .listensTo([Say])
      .emits([Said])
      .folds([Heard])
      .logic(async ({ inbox, folds, emit, signal }) => {
        while (!signal.aborted && !taken.includes('3')) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          taken.push(...inbox.take([Say]).map(({ payload }) => payload.text));
        }
        emit(Said.make({ text: (await folds.heard()).join() }));
      });
    const shared = shareStore();
    const options = { hasSpeaker: false, agents: [reader] };
    const one = await startTalk({ store: slow(shared.inner) }, options);
    const other = await startTalk(shared, options);
    const run = await one.app.start(say('1'), { contextId });
    const steering = other.app.start(say('2'), steer({ runId: 'mine' }));
    const isTaken = vi.waitFor(() => expect(taken).toEqual(['2']), { interval: 1 });
    // The store has less than ten seconds, else the run fails.
    await letTimePass(isTaken, 20);
    expect(await soon(other.app.cancel('mine'))).toBe(true);
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
    stored();
    // The agent goes on, and gets the next one.
    const next = await soon(other.app.start(say('3'), steer()));
    expect(next.runId).toBe(run.runId);
    expect((await soon(run.outcome())).status).toBe('completed');
    await expectNothingLeft(one, other);
    // It is not in what the agent reads then either.
    expect(await logOf(shared)).toEqual(['0 say 1', '0 say 3', '0 said 1,3', '0 run.completed']);
  });

  it('is cancelled when a `LoopAgent` was about to answer it, and what that has said is its answer', async () => {
    const { slow, stored } = slowToTake();
    let answer = (): void => {};
    const mayAnswer = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const model = scriptedModel(() => ({ text: 'an answer', waitFor: mayAnswer }));
    const options = { hasSpeaker: false, agents: [LoopAgent.of('assistant', { model })] };
    const shared = shareStore();
    const one = await startTalk({ store: slow(shared.inner) }, options);
    const other = await startTalk(shared, options);
    const run = await one.app.start(UserMessage.make({ text: '1' }), { contextId });
    const message = UserMessage.make({ text: '2' });
    const steering = other.app.start(message, steer({ runId: 'mine' }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    answer();
    // The answer is a step, as the turn is to go on with the message.
    const isStep = vi.waitFor(
      async () => expect(await shared.stored()).toEqual([UserMessage.name, AssistantStep.name]),
      { interval: 1 },
    );
    await letTimePass(isStep, 20);
    expect(await soon(other.app.cancel('mine'))).toBe(true);
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
    stored();
    expect((await soon(run.outcome())).status).toBe('completed');
    await expectNothingLeft(one, other);
    // The model is not asked again, as there is nothing new.
    expect((await shared.stored()).slice(2)).toEqual([
      AssistantMessage.name,
      'm4trix:run.completed',
    ]);
    expect(model.requests).toHaveLength(1);
  });

  it('is cancelled when the store does not say what has become of it', async () => {
    let isAsked = false;
    const refuse = changeRuns(({ get }) => ({
      get: async (...run) => {
        if (run[1] !== 'mine') return get(...run);
        isAsked = true;
        throw new Error('no');
      },
    }));
    const { shared, one, other, run } = await twoProcesses({}, refuse);
    const steering = other.app.start(say('2'), steer({ runId: 'mine' }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    expect(await soon(other.app.cancel('mine'))).toBe(true);
    expect(isAsked).toBe(true);
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
    await until(() => expect(waitingIn(one)).toEqual([]));
    one.release('1');
    await soon(run.outcome());
    await expectNothingLeft(one, other);
    expect(await logOf(shared)).toEqual(oneOnly);
  });

  it('is over when the store has begun its run and nobody was told that', async () => {
    let isLate = false;
    const lose = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, async (call, goOn, args) => {
        const answer = await goOn();
        const isBegun = call === 'runs.open' && (answer as { status: string }).status === 'opened';
        if (!isLate || !isBegun || (args[0] as { runId: string }).runId !== 'mine') return answer;
        isLate = false;
        return new Promise(() => {});
      });
    const { shared, one, other, run } = await twoProcesses({}, lose);
    const steering = other.app.start(say('2'), steer({ runId: 'mine' }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    isLate = true;
    await soon(run.cancel());
    await letTimePass(
      vi.waitFor(() => expect(isLate).toBe(false), { interval: 1 }),
      20,
    );
    await soon(other.app.cancel('mine'));
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
    await expectNothingLeft(one, other);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await logOf(shared)).toEqual([
      '0 say 1',
      '0 run.cancelled',
      '1 say 2',
      '1 run.cancelled',
    ]);
    expect([one.heard, other.heard]).toEqual([['1'], []]);
    expect(await soon(shared.runs.get(key, 'mine'))).toMatchObject({ open: false });
  });

  it('is not begun again when the store says only later that it is cancelled', async () => {
    let areRefused = false;
    const refuse = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, (_, goOn) => (areRefused ? Promise.reject(new Error('no')) : goOn()));
    const { shared, one, other, run } = await twoProcesses({}, refuse);
    const steering = other.app.start(say('2'), steer({ runId: 'mine' }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    areRefused = true;
    const cancelled = other.app.cancel('mine');
    expect(await soon(cancelled)).toBe(true);
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('requested'));
    expect(waitingIn(one)).toEqual(['2']);
    areRefused = false;
    await until(() => expect(waitingIn(one)).toEqual([]));
    one.release('1');
    await soon(run.outcome());
    await expectNothingLeft(one, other);
    expect(await logOf(shared)).toEqual(oneOnly);
  });

  it('is gone with its conversation', async () => {
    const { shared, one, other, steering } = await waiting();
    await soon(other.app.deleteConversation({ contextId }));
    expect(await soon((await soon(steering)).outcome())).toEqual(cancelledWith('deleted'));
    // The process of the run finds out when it wants to write.
    one.releaseAll();
    await expectNothingLeft(one, other);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await logOf(shared)).toEqual([]);
    expect(one.heard).toEqual(['1']);
  });
});

describe('a message that steers elsewhere, when one of the apps is stopped', () => {
  it('goes into the run all the same when the app that it was sent to is stopped', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const steering = other.app.start(say('2'), steer({ runId: 'mine' }));
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    await soon(other.stop());
    const outcome = await soon((await soon(steering)).outcome().catch((error: unknown) => error));
    expect(outcome).toBeInstanceOf(NetworkStoppedError);
    expect(outcome).toMatchObject({ goesOnElsewhere: true });
    one.releaseAll();
    await soon(run.outcome());
    await expectNothingLeft(one);
    expect(await logOf(shared)).toEqual(oneRun);
  });

  it('goes into the run that is handed over when its own app is stopped', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    await soon(one.stop());
    await expect(run.outcome()).rejects.toThrow(NetworkStoppedError);
    other.releaseAll();
    const handle = await soon(steering);
    expect(handle.runId).toBe(run.runId);
    expect((await soon(handle.outcome())).status).toBe('completed');
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.recovered', '0 said 1', '0 say 2', '0 said 2', '0 run.completed'],
    ]);
    expect(one.heard).toEqual(['1']);
    expect([one.warn, one.error, other.warn, other.error].map(({ mock }) => mock.calls)).toEqual(
      Array.from({ length: 4 }, () => []),
    );
  });

  it('begins a run where it was sent when that of the run is stopped, and leaves none', async () => {
    const { shared, one, other, run } = await twoProcesses({ start: { recovery: false } });
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    await soon(one.stop());
    expect(await soon(run.outcome())).toEqual(cancelledWith('shutdown'));
    other.release('2');
    const handle = await soon(steering);
    expect((await soon(handle.outcome())).status).toBe('completed');
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 run.cancelled', '1 say 2', '1 said 2', '1 run.completed'],
    ]);
    expect(one.heard).toEqual(['1']);
    expect([one.warn, one.error, other.warn, other.error].map(({ mock }) => mock.calls)).toEqual(
      Array.from({ length: 4 }, () => []),
    );
  });
});

describe('a message that steers elsewhere, and what else there is', () => {
  it('goes into a run that begins next to that one in its own process', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    const beside = await other.app.start(say('3'), { contextId, whenBusy: 'parallel' });
    other.releaseAll();
    expect((await soon(steering)).runId).toBe(beside.runId);
    await until(() => expect(waitingIn(one)).toEqual([]));
    one.releaseAll();
    await soon(run.outcome());
    await expectNothingLeft(one, other);
    expect(one.heard).toEqual(['1']);
    expect((await logOf(shared)).filter((it) => it.includes('say 2'))).toEqual(['1 say 2']);
  });

  it('is followed from its own process when a run there has it, whoever sees that first', async () => {
    /** It has the message in the run for a while before it says so. */
    const slow = changeRuns(({ open }) => ({
      open: async (run) => {
        const answer = await open(run);
        if ((run.data as RunData).takenBy) {
          await new Promise((resolve) => setTimeout(resolve, 2 * BEAT));
        }
        return answer;
      },
    }));
    const { shared, one, other } = await twoProcesses({}, slow);
    const steering = other.app.start(say('2'), steer());
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    const beside = await other.app.start(say('3'), { contextId, whenBusy: 'parallel' });
    other.releaseAll();
    const handle = await soon(steering);
    expect(handle.runId).toBe(beside.runId);
    expect((await soon(handle.outcome())).status).toBe('completed');
    one.releaseAll();
    await expectNothingLeft(one, other);
    expect(other.heard).toEqual(['3', '2']);
    expect((await logOf(shared)).filter((it) => it.includes('say 2'))).toEqual(['1 say 2']);
  });

  /** A page sends `2` to a process, which begins a run besides that can take it. */
  const sentToOther = async (wrap: (store: AgentNetworkStore) => AgentNetworkStore) => {
    const processes = await twoProcesses({}, wrap);
    const { one, other } = processes;
    const events: Envelope[] = [];
    const body = JSON.stringify({ text: '2' });
    const headers = { 'content-type': 'application/json' };
    const request = new Request('http://test/', { method: 'POST', body, headers });
    const api = other.app.expose(registerSSEStream({ triggerEvents: [Say], whenBusy: 'steer' }));
    const reading = api.createStream({ contextId, runId: 'mine', request }, async (stream) => {
      for await (const event of stream) events.push(event);
    });
    await until(() => expect(waitingIn(one)).toEqual(['2']));
    await other.app.start(say('3'), { contextId, whenBusy: 'parallel' });
    return { ...processes, events, reading };
  };

  it('is told once when it is cancelled while a run in its own process gets it', async () => {
    const hasIt = createDoor();
    const hasSaid = createDoor();
    /** The store has the message in the run, and says so only to who takes it back. */
    const slow = changeRuns(({ open, send }) => ({
      open: async (run) => {
        const { takenBy, withdrawn } = run.data as RunData;
        const answer = await open(run);
        if (takenBy) {
          hasIt.open();
          await hasSaid.opened;
        }
        if (withdrawn) setTimeout(hasSaid.open, 1);
        return answer;
      },
      send: async (of, runId, message) => {
        if ((message.body as RunRequest).kind === 'cancel') await hasIt.opened;
        return send(of, runId, message);
      },
    }));
    const { one, other, events, reading } = await sentToOther(slow);
    const cancelling = other.app.cancel('mine');
    other.release('3');
    await soon(hasIt.opened);
    expect(await soon(cancelling)).toBe(false);
    await until(() => expect(other.heard).toEqual(['3', '2']));
    other.release('2');
    await soon(reading);
    expect(names(events)).toEqual(['m4trix:run.queued', 'say', 'said', 'm4trix:run.completed']);
    one.releaseAll();
    await expectNothingLeft(one, other);
  });

  it('is cancelled by who has asked for it, also when a run in its own process was to get it', async () => {
    /** That run asks for it when the other process has just taken it back. */
    const late = changeRuns(({ open, get }) => ({
      open: async (run) => {
        if ((run.data as RunData).takenBy) {
          await vi.waitFor(async () => expect((await get(run.key, 'mine'))?.open).toBe(false));
        }
        return open(run);
      },
    }));
    const { shared, one, other, events, reading } = await sentToOther(late);
    const cancelling = other.app.cancel('mine');
    other.releaseAll();
    expect(await soon(cancelling)).toBe(true);
    await soon(reading);
    expect(names(events)).toEqual(['m4trix:run.queued', 'm4trix:run.cancelled']);
    one.releaseAll();
    await expectNothingLeft(one, other);
    expect(other.heard).toEqual(['3']);
    expect((await logOf(shared)).filter((line) => line.endsWith('say 2'))).toEqual([]);
  });

  it('waits where it was sent when that process cannot read it', async () => {
    const shared = shareStore();
    const one = await startTalk(shared);
    const Newer = AgentNetworkEvent.of('say', S.Struct({ text: S.Number }));
    const other = await startTalk(shared, {
      hasSpeaker: false,
      agents: [
        Agent.of('newer')
          .listensTo([Newer])
          .emits([Said])
          .logic(({ triggerEvent, emit }) =>
            emit(Said.make({ text: `${triggerEvent.payload.text}` })),
          ),
      ],
    });
    const run = await one.app.start(say('1'), { contextId });
    const steering = other.app.start(Newer.make({ text: 2 }), steer());
    await until(() => expect(one.warn).toHaveBeenCalledTimes(1));
    expect(one.warn.mock.calls[0]?.[0]).toMatch(
      /^\[m4trix\] cannot read say, which another process has sent: [\s\S]*text: Expected string\. It waits there for its turn$/,
    );
    one.releaseAll();
    await soon(run.outcome());
    await soon((await soon(steering)).outcome());
    expect(await logOf(shared)).toEqual([...oneOnly, '1 say 2', '1 said 2', '1 run.completed']);
    // It is told once.
    expect(one.warn).toHaveBeenCalledTimes(1);
  });
});
