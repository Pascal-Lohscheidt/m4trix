import { Redacted, Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import {
  type ProxyExposeContext,
  registerCustomProxy,
  registerSSEStream,
} from '../io/proxy-consumer.js';
import { InvalidEventError } from '../validation.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { letTimePass } from './fake-clock.spec-helper.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';
import {
  BEAT,
  changeRuns,
  contextId,
  key,
  SECOND,
  shareStore,
  soon,
  startTalk,
  timeOf,
  useTalks,
} from './talks.spec-helper.js';
import { Said, Say, say, type TalkOptions } from './when-busy.spec-helper.js';

useTalks();

const MayI = AgentNetworkEvent.of('may-i', S.Struct({ what: S.String }));
const YouMay = AgentNetworkEvent.of('you-may', S.Struct({ until: S.Date }));
const Nod = AgentNetworkEvent.of('nod', S.Struct({ deep: S.Boolean }), { transient: true });
const until = new Date('2027-01-01T00:00:00.000Z');
const youMay = YouMay.make({ until });

/** Asks for leave once for each word of `text`, and then says how long it has it. */
const asker = Agent.of('asker')
  .listensTo([Say])
  .emits([MayI, Said])
  .logic(async ({ triggerEvent, emit, ask }) => {
    let last = '';
    for (const what of triggerEvent.payload.text.split(' ')) {
      const answer = await ask(MayI.make({ what }), [YouMay, Nod]);
      last = answer.name === 'nod' ? 'nod' : answer.payload.until.toISOString();
    }
    emit(Said.make({ text: last }));
  });
const talk = { agents: [asker], hasSpeaker: false };

/** Two processes. In the first one an agent asks for an answer. */
async function askInOne(
  text = 'go',
  {
    one: changeOne = (it) => it,
    other: changeOther = (it) => it,
    agent = asker,
  }: Partial<Record<'one' | 'other', (store: AgentNetworkStore) => AgentNetworkStore>> & {
    readonly agent?: NonNullable<TalkOptions['agents']>[number];
  } = {},
) {
  const shared = shareStore();
  const options = { ...talk, agents: [agent] };
  const one = await startTalk({ store: changeOne(shared.store) }, options);
  const other = await startTalk({ store: changeOther(shared.store) }, options);
  const run = await one.app.start(say(text), { contextId });
  const requests = run.events([MayI])[Symbol.asyncIterator]();
  const nextRequest = async () => (await soon(requests.next())).value.meta;
  return { shared, one, other, run, nextRequest };
}

describe('an answer for an agent in another process', () => {
  it('gets there within two or three signs of life of that process', async () => {
    const { shared, other, run, nextRequest } = await askInOne();
    const request = await nextRequest();
    const replied = other.app.reply(request, youMay);
    expect(await timeOf(replied)).toBeLessThanOrEqual(2 * BEAT);
    expect(await replied).toBe(true);

    expect((await soon(run.outcome())).status).toBe('completed');
    const stored = await shared.inner.readRun(key, run.runId);
    expect(stored.map(({ name }) => name)).toEqual([
      'say',
      'may-i',
      'you-may',
      'said',
      'm4trix:run.completed',
    ]);
    expect(stored[2]).toMatchObject({
      payload: { until: until.toISOString() },
      meta: { causationId: request.eventId, correlationId: request.correlationId },
    });
    expect(stored[3]?.payload).toEqual({ text: until.toISOString() });
  });

  it('answers one question, whoever sends it, and however often', async () => {
    const { one, other, nextRequest } = await askInOne('go come');
    const request = await nextRequest();
    const replies = Promise.all([
      other.app.reply(request, youMay),
      other.app.reply(request, youMay),
      one.app.reply(request, youMay),
    ]);
    expect((await soon(replies)).sort()).toEqual([false, false, true]);
    expect(await soon(other.app.reply(request, youMay))).toBe(false);
    expect(await soon(other.app.reply(await nextRequest(), youMay))).toBe(true);
  });

  it('may be transient: the agent gets it, the store of events does not', async () => {
    const { shared, other, run, nextRequest } = await askInOne();
    expect(await soon(other.app.reply(await nextRequest(), Nod.make({ deep: true })))).toBe(true);
    await soon(run.outcome());
    expect(await shared.stored()).toEqual(['say', 'may-i', 'said', 'm4trix:run.completed']);
  });

  it('is not taken when it is not what the process of the run knows under that name', async () => {
    const { shared, other, nextRequest } = await askInOne();
    const { store } = shared;
    // An older version of the app, which does not know the answer.
    const old = await startTalk({ store });
    const request = await nextRequest();
    const wrong = old.app.reply(request, { name: 'you-may', payload: { until: 'soon' } });
    await expect(soon(wrong)).rejects.toThrow(InvalidEventError);
    await expect(wrong).rejects.toThrow('- until: ');
    expect(await soon(other.app.reply(request, youMay))).toBe(true);
  });

  it('is said to be taken also when the run has ended with it', async () => {
    let isAsked = false;
    const { other, one, run, nextRequest } = await askInOne('go', {
      // It gets to the notes of the run too late: that is over.
      other: changeRuns((runs) => ({
        notes: async (...args) => {
          isAsked = true;
          await soon(run.outcome());
          return runs.notes(...args);
        },
      })),
    });
    expect(await soon(other.app.reply(await nextRequest(), youMay))).toBe(true);
    expect(isAsked).toBe(true);
    expect(one.error).not.toHaveBeenCalled();
  });

  it('is not taken by a run that ends before it is read', async () => {
    const { shared, other, run, nextRequest } = await askInOne();
    const replied = other.app.reply(await nextRequest(), youMay);
    await soon(run.cancel());
    expect(await soon(replied)).toBe(false);
    expect(await shared.stored()).toEqual(['say', 'may-i', 'm4trix:run.cancelled']);
  });

  it('is taken by none when it says so: neither then nor later', async () => {
    let isAsleep = false;
    const { other, run, nextRequest } = await askInOne('go', {
      one: changeRuns((runs) => ({
        heartbeat: async (beat) => {
          const { messages, lapses } = await runs.heartbeat(beat);
          return { lapses, messages: isAsleep ? [] : messages };
        },
      })),
    });
    const request = await nextRequest();
    isAsleep = true;
    const replied = other.app.reply(request, youMay);
    expect(await timeOf(replied)).toBeLessThanOrEqual(3 * BEAT + 100);
    expect(await replied).toBe(false);
    isAsleep = false;
    await vi.advanceTimersByTimeAsync(5 * BEAT);
    expect(await other.app.history({ contextId, runId: run.runId }).run()).toHaveLength(2);
    // The question is still open.
    expect(await soon(other.app.reply(request, youMay))).toBe(true);
    expect((await soon(run.outcome())).status).toBe('completed');
  });

  it('is taken when the store hears of that only at the second or third time', async () => {
    let failures = 1;
    const { other, nextRequest } = await askInOne('go', {
      one: changeRuns((runs) => ({
        note: async (...args) => {
          if (failures-- > 0) throw new Error('down');
          return runs.note(...args);
        },
      })),
    });
    expect(await soon(other.app.reply(await nextRequest(), youMay))).toBe(true);
    expect(failures).toBeLessThan(0);
  });

  it('is stored once it is taken, also when the agent gives up and is done before that', async () => {
    const hasty = Agent.of('hasty')
      .listensTo([Say])
      .emits([MayI, Said])
      .logic(async ({ ask, emit }) => {
        const asked = ask(MayI.make({ what: 'go' }), YouMay, { timeout: 1.5 * BEAT });
        await asked.catch((error) => emit(Said.make({ text: error.name })));
      });
    let isLost = false;
    const { shared, other, run, nextRequest } = await askInOne('go', {
      one: changeRuns((runs) => ({
        // The answer to the first note gets lost, so it is written again a moment later.
        note: async (...args) => {
          const note = await runs.note(...args);
          if (isLost) return note;
          isLost = true;
          throw new Error('the connection broke');
        },
      })),
      agent: hasty,
    });
    expect(await soon(other.app.reply(await nextRequest(), youMay))).toBe(true);
    expect((await soon(run.outcome())).status).toBe('completed');
    expect(await shared.stored()).toEqual([
      ...['say', 'may-i', 'said', 'you-may', 'm4trix:run.completed'],
    ]);
  });

  it('goes to the next question when the first one was given up while the store was asked', async () => {
    let letNoteGo: (() => void) | undefined;
    const { shared, one, other, run, nextRequest } = await askInOne('patient go', {
      one: changeRuns((runs) => ({
        note: async (...args) => {
          await new Promise<void>((resolve) => {
            letNoteGo ??= resolve;
            if (letNoteGo !== resolve) resolve();
          });
          return runs.note(...args);
        },
      })),
    });
    const request = await nextRequest();
    // Its sender has given up when the process of the run gets to say that it is taken.
    expect(await soon(other.app.reply(request, youMay))).toBe(false);
    letNoteGo?.();
    await vi.advanceTimersByTimeAsync(BEAT);
    expect(await shared.stored()).toEqual(['say', 'may-i']);
    expect(await soon(one.app.reply(request, youMay))).toBe(true);
    expect(await soon(other.app.reply(await nextRequest(), youMay))).toBe(true);
    expect((await soon(run.outcome())).status).toBe('completed');
  });

  it('is not taken when its process has lost the run to another one by then', async () => {
    let isLost = false;
    const { shared, other, nextRequest } = await askInOne('go', {
      one: changeRuns((runs) => ({
        note: async (...args) => {
          if (!isLost) {
            isLost = true;
            shared.letLeasesEnd();
            await runs.claim({ owner: 'new', leaseMs: 30 * SECOND, network: 'support', limit: 9 });
          }
          return runs.note(...args);
        },
      })),
    });
    expect(await soon(other.app.reply(await nextRequest(), youMay))).toBe(false);
    expect(isLost).toBe(true);
    expect(await shared.stored()).toEqual(['say', 'may-i']);
  });

  it('is not taken when the process of the run is gone, and none carries it on', async () => {
    const shared = shareStore();
    const other = await startTalk(shared, { ...talk, start: { recovery: false } });
    await openAsKilled(shared.runs);
    const request = { runId: 'gone', contextId };
    const replied = other.app.reply(request, youMay);
    expect(await timeOf(replied)).toBeLessThanOrEqual(3 * BEAT + 100);
    expect(await replied).toBe(false);
    shared.letLeasesEnd();
    expect(await timeOf(other.app.reply(request, youMay))).toBeLessThanOrEqual(200);
    expect(await shared.stored()).toEqual(['say', 'm4trix:run.failed']);
  });
});

/** A run whose process was killed a moment ago. */
const openAsKilled = (runs: RunLedger) =>
  runs.open({
    key,
    runId: 'gone',
    start: {
      name: 'say',
      meta: { runId: 'gone', contextId, eventId: 'e1' },
      payload: { text: 'a' },
    },
    owner: 'killed',
    leaseMs: 30 * SECOND,
    network: 'support',
    slot: 'exclusive',
    data: { version: 1, start: { eventId: 'e1', name: 'say' } },
  });

describe('an event that is published for a run in another process', () => {
  const given = { until: until.toISOString() };

  /** What a proxy can do in a process that does not have the run. */
  async function proxyIn(
    shared: Pick<Parameters<typeof startTalk>[0], 'store'>,
    options: TalkOptions = talk,
  ) {
    const { app } = await startTalk(shared, options);
    const handle = app.expose(registerSSEStream({ triggerEvents: [Say] }));
    let proxy: ProxyExposeContext<never, { channel?: string }> | undefined;
    app.expose(
      registerCustomProxy({
        kind: 'sse',
        options: {},
        expose: (context: NonNullable<typeof proxy>) => {
          proxy = context;
          return handle;
        },
      }),
    );
    return { handle, inbound: (proxy as NonNullable<typeof proxy>).publishInbound };
  }

  it('is published there once, by its value or as it came from a client', async () => {
    const { shared, run, nextRequest } = await askInOne('go come');
    const { inbound, handle } = await proxyIn(shared);
    const { correlationId } = await nextRequest();
    const meta = { runId: run.runId, contextId, correlationId };
    expect(await inbound({ name: 'you-may', payload: given, meta })).toBe(true);
    const second = await nextRequest();
    expect(await handle.publish(youMay, { meta: second })).toBe(true);
    expect((await soon(run.outcome())).status).toBe('completed');
    expect((await shared.stored()).filter((name) => name === 'you-may')).toHaveLength(2);
    // It is over: an event from outside begins none under its id.
    expect(await inbound({ name: 'you-may', payload: given, meta })).toBe(false);
  });

  it('is refused at once when it is wrong, and there when only that process knows', async () => {
    const { shared, one, run, nextRequest } = await askInOne();
    const { inbound } = await proxyIn(shared);
    const old = await proxyIn(shared, {});
    const meta = { runId: run.runId, contextId };
    await nextRequest();
    const wrong = { name: 'say', payload: { text: 7 }, meta };
    await expect(inbound(wrong)).rejects.toThrow(InvalidEventError);
    expect(await old.inbound({ name: 'may-i', payload: { what: 7 }, meta })).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * BEAT);
    expect(one.warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('refused may-i, which another process has sent: InvalidEventError'),
    ]);
    expect(await shared.stored()).toEqual(['say', 'may-i']);
  });

  it('never takes a secret through the store', async () => {
    const Key = AgentNetworkEvent.of('key', S.Struct({ keys: S.Array(S.Redacted(S.String)) }), {
      transient: true,
    });
    const vault = Agent.of('vault')
      .listensTo([Key])
      .logic(async () => {});
    const { shared, run, nextRequest } = await askInOne();
    const { inbound, handle } = await proxyIn(shared, { agents: [vault], hasSpeaker: false });
    const meta = await nextRequest();
    const key = Key.make({ keys: [Redacted.make('s3cret')] });
    await expect(handle.publish(key, { meta })).rejects.toThrow('- keys[*]: a secret (S.Redacted)');
    const sent = { name: 'key', payload: { keys: ['s3cret'] }, meta };
    await expect(inbound(sent)).rejects.toThrow('- keys[*]: a secret (S.Redacted)');
    await soon(run.cancel());
  });

  it('is an answer without an app, too', async () => {
    const { shared, run, nextRequest } = await askInOne('go come');
    const { network } = await startTalk(shared, talk);
    const { reply } = network.expose(registerSSEStream({ triggerEvents: [Say] }));
    expect(await soon(reply(await nextRequest(), youMay))).toBe(true);
    expect(await soon(reply(await nextRequest(), Nod.make({ deep: true })))).toBe(true);
    expect((await soon(run.outcome())).status).toBe('completed');
  });

  it('is not published in a run that is over by then', async () => {
    const { shared, run, nextRequest } = await askInOne('go', {});
    let isOver = false;
    const { handle } = await proxyIn({
      store: changeRuns((runs) => ({
        send: async (...args) => {
          await soon(run.cancel());
          isOver = true;
          return runs.send(...args);
        },
      }))(shared.store),
    });
    await nextRequest();
    expect(await soon(handle.publish(youMay, { meta: { runId: run.runId, contextId } }))).toBe(
      false,
    );
    expect(isOver).toBe(true);
  });
});

describe('a run that has just begun in another process, and still waits in this one', () => {
  /** Two processes have the message `go`, which begins a run in the second one. */
  async function beginInOther() {
    const shared = shareStore();
    const one = await startTalk(shared, talk);
    const other = await startTalk(shared, talk);
    const first = await one.app.start(say('stay'), { contextId });
    const steer = { contextId, whenBusy: 'steer', runId: 'mine' } as const;
    const steering = other.app.start(say('go'), steer);
    const inLine = () => one.network.getRunPlaces().waitingIn(key);
    await soon(vi.waitFor(() => expect(inLine()).toHaveLength(1)));
    await soon(first.cancel());
    const run = await letTimePass(steering, 1);
    const asked = await letTimePass(run.events([MayI])[Symbol.asyncIterator]().next(), 1);
    // It has not heard of that.
    expect(inLine()).toHaveLength(1);
    return { shared, one, run, meta: asked.value.meta };
  }

  it('gets the answer that is sent here', async () => {
    const { one, run, meta } = await beginInOther();
    expect(await soon(one.app.reply(meta, youMay))).toBe(true);
    expect((await soon(run.outcome())).status).toBe('completed');
  });

  it('gets an event that is published here', async () => {
    const { shared, one, run, meta } = await beginInOther();
    const handle = one.app.expose(registerSSEStream({ triggerEvents: [Say] }));
    expect(await soon(handle.publish(youMay, { meta }))).toBe(true);
    expect((await soon(run.outcome())).status).toBe('completed');
    expect((await shared.stored()).filter((name) => name === 'you-may')).toHaveLength(1);
  });
});

describe('a message that no version of this package has sent', () => {
  it('is left alone, and one that wants too much is refused', async () => {
    const { shared, one, run, nextRequest } = await askInOne();
    await nextRequest();
    const event = { version: 1, kind: 'event', payload: {}, meta: {}, isReply: true };
    const bodies = [null, { version: 2, kind: 'cancel' }, { version: 1, kind: 'dance' }];
    for (const [index, body] of [...bodies, { ...event, name: 'm4trix:run.failed' }].entries()) {
      expect(await shared.runs.send(key, run.runId, { id: `m${index}`, body })).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(2 * BEAT);
    const record = await shared.runs.get(key, run.runId);
    expect(await shared.runs.notes(record as RunRecord)).toEqual([
      {
        id: 'reply:m3',
        value: {
          isTaken: false,
          issues: [{ path: '', message: expect.stringContaining('ReservedEventNameError') }],
        },
      },
    ]);
    expect(one.warn).not.toHaveBeenCalled();
    expect(await shared.stored()).toEqual(['say', 'may-i']);
  });
});
