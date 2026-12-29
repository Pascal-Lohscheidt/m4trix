import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { ChannelName } from './channel.js';
import type { Envelope } from './envelope.js';
import { eventually } from './fake-clock.spec-helper.js';
import {
  contextId,
  listen,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from './processes.spec-helper.js';
import type { RunHandle } from './run-options.js';
import type { RunningRun } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import { createTalk, Said, Say, say } from './when-busy.spec-helper.js';

/**
 * A run may go on for days and take thousands of messages (`whenBusy: 'steer'`). Who sent one has a
 * handle, and with it the events of the run from that message on.
 */

useFakeProcesses();

const steer = { contextId, whenBusy: 'steer' } as const;

type OpenRunOptions = {
  /** Nobody has a handle of it. */
  readonly isPublished: boolean;
  /** Whether the store refuses to put what is said into the run. */
  readonly isRefused?: (event: StoredEvent) => boolean;
};

/** A run that is at work on the first message. */
async function openRun({ isPublished, isRefused = () => false }: OpenRunOptions) {
  const shared = sharedStore();
  const store = onEachWrite(shared.store, async (event, goOn) => {
    if (isRefused(event)) throw new Error('the store is away');
    await goOn();
  });
  const talk = createTalk({ setup: { store, name: 'support' } });
  const app = await talk.network.start();
  stopAfterwards(app);
  if (isPublished) {
    const first = Say.makeBound({ runId: 'published', contextId }, { text: '1' });
    Effect.runFork(app.plane.publish(ChannelName('main'), first));
  } else await app.start(say('1'), { contextId });
  await eventually(() => expect(talk.heard).toEqual(['1']));
  const [running] = talk.network.getRunRegistry().all();
  const { run, meta } = running as RunningRun;
  /** The agent answers what it has, and gets `text`, which begins with its handle. */
  const send = async (text: string): Promise<RunHandle> => {
    const before = talk.heard.at(-1) as string;
    const starting = app.start(say(text), steer);
    talk.release(before);
    const handle = await soon(starting);
    await eventually(() => expect(talk.heard).toContain(text));
    return handle;
  };
  /** Another process has the run from now on. */
  const takeOver = async (): Promise<RunRecord> => {
    const records = await shared.takeOver();
    return records.find(({ runId }) => runId === meta.runId) as RunRecord;
  };
  return {
    ...talk,
    shared,
    app,
    runId: meta.runId,
    listening: vi.spyOn(run, 'listen'),
    send,
    takeOver,
  };
}

const textsOf = (events: readonly Envelope[]) =>
  events.map(({ name, payload }) => (payload as { text?: string }).text ?? name);
const end = 'm4trix:run.completed';

describe.each([
  { which: 'that has a handle itself', isPublished: false },
  { which: 'that nobody has a handle of', isPublished: true },
])('the handles of messages that steer a run $which', ({ isPublished }) => {
  it('each have it from their message on', async () => {
    const { runId, send, releaseAll } = await openRun({ isPublished });
    const [second, third] = [await send('2'), await send('3')];
    const early = listen(third.events());
    const fourth = await send('4');
    releaseAll();
    for (const handle of [second, third, fourth]) {
      expect(handle.runId).toBe(runId);
      expect((await soon(handle.outcome())).status).toBe('completed');
    }
    await soon(early.done);
    const read = async (handle: RunHandle, only = handle.events()) => {
      const reading = listen(only);
      await soon(reading.done);
      return textsOf(reading.heard);
    };
    expect(textsOf(early.heard)).toEqual(['3', '3', '4', '4', end]);
    expect(await read(second)).toEqual(['2', '2', '3', '3', '4', '4', end]);
    expect(await read(third)).toEqual(['3', '3', '4', '4', end]);
    expect(await read(fourth)).toEqual(['4', '4', end]);
    expect(await read(third, third.events([Said]))).toEqual(['3', '4']);
  });

  it('have a run of their own when that one did not get the message after all', async () => {
    let first: string | undefined;
    const { app, runId, heard, release, releaseAll, error } = await openRun({
      isPublished,
      isRefused: ({ payload, meta }) =>
        meta.runId === first && (payload as { text?: string }).text === '2',
    });
    first = runId;
    const starting = app.start(say('2'), steer);
    release('1');
    const handle = await soon(starting);
    expect(handle.runId).not.toBe(runId);
    expect(error).toHaveBeenCalled();
    releaseAll();
    const reading = listen(handle.events());
    await soon(reading.done);
    expect(textsOf(reading.heard)).toEqual(['m4trix:run.queued', '2', '2', end]);
    expect(heard).toEqual(['1', '2']);
  });

  it('are not told of each of its events one by one', async () => {
    const { send, listening } = await openRun({ isPublished });
    for (let n = 2; n < 20; n++) await send(`${n}`);
    // Else a run with 5,000 messages keeps 12 million notes of them.
    expect(listening).toHaveBeenCalledTimes(isPublished ? 1 : 0);
  });

  it('all have what another process adds, once that has taken the run over', async () => {
    const { shared, send, takeOver, release, error } = await openRun({ isPublished });
    const handles = [await send('2'), await send('3')];
    const early = handles.map((handle) => listen(handle.events()));
    const theirs = await takeOver();
    release('3');
    await eventually(() => expect(error).toHaveBeenCalled());
    await shared.goOn(theirs, 'said', { text: 'from there' });
    await shared.end(theirs, 'completed', { reason: 'settled' });
    const late = handles.map((handle) => listen(handle.events()));
    for (const [second, third] of [early, late]) {
      await soon(Promise.all([second?.done, third?.done]));
      expect(textsOf(second?.heard ?? [])).toEqual(['2', '2', '3', 'from there', end]);
      expect(textsOf(third?.heard ?? [])).toEqual(['3', 'from there', end]);
    }
  });
});
