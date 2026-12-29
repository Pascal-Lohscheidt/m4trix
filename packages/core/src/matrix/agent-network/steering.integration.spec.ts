import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ContextFold } from '../context/context-fold.js';
import { Tool } from '../tool.js';
import type { AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { storeKeyOf } from './history.js';
import { inspectEventPlane } from './plane-internals.js';
import { ConversationBusyError, NoListenerError, RunEndedError } from './run-errors.js';
import type { StartRunOptions } from './run-options.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import {
  areTalksShared,
  collect,
  createTalk,
  names,
  Said,
  Say,
  say,
} from './when-busy.spec-helper.js';

const contextId = 'c';
const steer = (options?: StartRunOptions): StartRunOptions => ({
  contextId,
  whenBusy: 'steer',
  ...options,
});

const settled = { status: 'completed', payload: { reason: 'settled' } };
const cancelled = (reason: string) => ({ status: 'cancelled', payload: { reason } });

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

type Options = Parameters<typeof createTalk>[0] & { readonly start?: NetworkStartOptions };
const open = async ({ start, ...options }: Options = {}) => {
  const talk = createTalk(options);
  const app = await talk.startApp(start);
  apps.push(app);
  /** Starts a run in the conversation, and waits until the agent is at work in it. */
  const busyWith = async (text: string, runOptions?: StartRunOptions) => {
    const run = await app.start(say(text), { contextId, ...runOptions });
    await vi.waitFor(() => expect(talk.atWork).toContain(text));
    return run;
  };
  /** Waits until so many wait in the conversation. */
  const inLine = (count: number) => talk.inLine(contextId, count);
  /** The name and the text of all that is stored. */
  const log = () =>
    talk.stored.map(({ name, payload }) =>
      [name.replace('m4trix:run.', ''), (payload as { text?: string }).text]
        .filter(Boolean)
        .join(' '),
    );
  return { ...talk, app, busyWith, inLine, log };
};

/** A gate for each step of an agent's logic: `await gate('a')` waits until `open('a')`. */
const createGates = () => {
  const reached: string[] = [];
  const opened = new Map<string, () => void>();
  return {
    reached,
    gate: (name: string) =>
      new Promise<void>((resolve) => {
        opened.set(name, resolve);
        reached.push(name);
      }),
    reach: (name: string) => vi.waitFor(() => expect(reached).toContain(name)),
    open: (name: string) => {
      opened.get(name)?.();
    },
  };
};

const textOf = ({ payload }: { readonly payload: unknown }) => (payload as { text: string }).text;

const Note = AgentNetworkEvent.of('note', S.Struct({ text: S.String }));
const note = (text: string) => Note.make({ text });
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
/** Nobody emits it: a run that waits for it stays open. */
const Never = AgentNetworkEvent.of('never', S.Struct({}));

/** One agent that is written like this; nobody else is there. */
const only = (...agents: ReadonlyArray<AnyAgent | { produce: () => AnyAgent }>) => ({
  hasSpeaker: false,
  agents,
});

describe("whenBusy: 'steer'", () => {
  test('the event waits outside the log, and is the next one of the agent that is at work', async () => {
    const talk = await open();
    const { app, busyWith, inLine, release, heard, log } = talk;
    const first = await busyWith('1');
    const starting = app.start(say('2'), steer({ runId: 'chosen' }));
    let handle: { readonly runId: string } | undefined;
    starting.then((run) => {
      handle = run;
    });
    await inLine(1);
    // Nobody has it yet, so nobody knows which run it will be.
    expect(heard).toEqual(['1']);
    expect(log()).toEqual(['say 1']);
    expect(handle).toBeUndefined();

    release('1');
    const second = await starting;
    await vi.waitFor(() => expect(heard).toEqual(['1', '2']));
    expect(second).toMatchObject({ runId: first.runId, contextId });
    expect(first.outcome).not.toBe(second.outcome);
    release('2');

    expect(await second.outcome()).toMatchObject(settled);
    expect(names(await collect(second.events()))).toEqual(['say', 'said', 'm4trix:run.completed']);
    expect(names(await collect(second.events([Said])))).toEqual(['said']);
    expect(log()).toEqual(['say 1', 'said 1', 'say 2', 'said 2', 'completed']);
    expect(talk.runsStored()).toEqual([first.runId]);
    // One run began and ended, whatever else there was to be one.
    expect(talk.traced).toEqual({ begun: [first.runId], ended: [first.runId] });
    expect(talk.metrics.filter(({ name }) => name === 'm4trix.run.duration_ms')).toHaveLength(1);
    await talk.expectNothingLeft();
  });

  test('without a run in the conversation it starts one, with the id it was given', async () => {
    const talk = await open();
    talk.releaseAll();
    const run = await talk.app.start(say('1'), steer({ runId: 'chosen' }));
    expect(run.runId).toBe('chosen');
    expect(await run.outcome()).toMatchObject(settled);
    expect(names(await collect(run.events()))).toEqual(['say', 'said', 'm4trix:run.completed']);
    // Nor when there is no such conversation.
    const other = await talk.app.start(say('2'), { whenBusy: 'steer' });
    expect(await other.outcome()).toMatchObject(settled);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'completed', 'say 2', 'said 2', 'completed']);
    await talk.expectNothingLeft();
  });

  test('a run that ends before any agent had time for it is followed by one that starts with it', async () => {
    const talk = await open({ endsOn: [Said] });
    const { app, busyWith, inLine, release, releaseAll } = talk;
    const first = await busyWith('1');
    const starting = [
      app.start(say('2'), steer({ runId: 'second' })),
      app.start(say('3'), steer()),
      app.start(say('4'), { contextId, runId: 'queued' }),
      app.start(say('5'), steer()),
    ];
    await inLine(4);
    release('1');
    releaseAll();
    const [second, third, fourth, fifth] = await Promise.all(starting);

    expect(second?.runId).toBe('second');
    expect(fourth?.runId).toBe('queued');
    for (const run of [first, second, third, fourth, fifth]) {
      expect(await run?.outcome()).toMatchObject({ payload: { event: 'said' } });
    }
    // In the order in which they came: each one ends its run, so none has time for the next.
    expect(talk.heard).toEqual(['1', '2', '3', '4', '5']);
    talk.expectOneAtATime();
    expect(talk.runsStored()).toHaveLength(5);
    await talk.expectNothingLeft();
  });

  test('an event that no agent listens to is refused at once', async () => {
    const { app, busyWith, log } = await open();
    await busyWith('1');
    await expect(app.start(note('?'), steer())).rejects.toThrow(NoListenerError);
    expect(log()).toEqual(['say 1']);
  });

  test('an agent with nothing else to do gets it at once, one that is at work as its next', async () => {
    const got: string[] = [];
    const idle = Agent.of('idle')
      .listensTo([Say, Note])
      .logic(async ({ triggerEvent }) => {
        if (textOf(triggerEvent) !== '1') got.push(textOf(triggerEvent));
      });
    const talk = await open({ agents: [idle] });
    const first = await talk.busyWith('1');
    const second = await talk.app.start(say('2'), steer());
    const third = await talk.app.start(note('3'), steer());
    expect([second.runId, third.runId]).toEqual([first.runId, first.runId]);
    await vi.waitFor(() => expect(got).toEqual(['2', '3']));
    expect(talk.heard).toEqual(['1']);
    expect(talk.log()).toEqual(['say 1', 'say 2', 'note 3']);
    talk.releaseAll();
    await first.outcome();
    expect(talk.heard).toEqual(['1', '2']);
    await talk.expectNothingLeft();
  });

  test('an agent that handles several events at once has time for as many', async () => {
    const { gate, reached, open: letGo } = createGates();
    const helper = Agent.of('helper')
      .listensTo([Note])
      .parallel(3)
      .logic(({ triggerEvent }) => gate(triggerEvent.payload.text));
    const talk = await open(only(helper));
    const runs = ['1', '2', '3', '4', '5'].map((text) => talk.app.start(note(text), steer()));
    await vi.waitFor(() => expect(reached).toEqual(['1', '2', '3']));
    expect(talk.log()).toEqual(['note 1', 'note 2', 'note 3']);
    letGo('2');
    await vi.waitFor(() => expect(reached).toEqual(['1', '2', '3', '4']));
    expect(talk.log()).toHaveLength(4);
    letGo('1');
    letGo('3');
    await vi.waitFor(() => expect(reached).toHaveLength(5));
    letGo('4');
    letGo('5');
    const ids = (await Promise.all(runs)).map(({ runId }) => runId);
    expect(new Set(ids).size).toBe(1);
    await talk.expectNothingLeft();
  });

  test('ten at once are handled one after the other, in the order they came', async () => {
    const talk = await open();
    const texts = Array.from({ length: 10 }, (_, i) => `${i + 1}`);
    const starting = texts.map((text) => talk.app.start(say(text), steer()));
    talk.releaseAll();
    const runs = await Promise.all(starting);
    for (const run of runs) expect(await run.outcome()).toMatchObject(settled);
    expect(talk.heard).toEqual(texts);
    expect(talk.log().filter((entry) => entry.startsWith('say'))).toEqual(
      texts.map((text) => `say ${text}`),
    );
    talk.expectOneAtATime();
    await talk.expectNothingLeft();
  });

  test('a run that waits for events from outside takes it as one', async () => {
    const answerer = Agent.of('answerer')
      .listensTo([Say, Note])
      .emits([Answer])
      .logic(async ({ triggerEvent, emit }) => {
        if (triggerEvent.name === 'note') emit(Answer.make({ text: triggerEvent.payload.text }));
      });
    const talk = await open({ ...only(answerer), endsOn: [Answer] });
    const first = await talk.app.start(say('1'), { contextId });
    const second = await talk.app.start(note('2'), steer());
    expect(second.runId).toBe(first.runId);
    expect(await second.outcome()).toMatchObject({ payload: { event: 'answer' } });
    expect(talk.log()).toEqual(['say 1', 'note 2', 'answer 2', 'completed']);
    await talk.expectNothingLeft();
  });

  test('app.run has the first answer that comes after its event, and does not end the run', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const answer = talk.app.run(say('2'), { ...steer(), until: Said });
    const failing = talk.app.run(say('3'), { ...steer(), until: Answer });
    await talk.inLine(2);
    talk.release('1');
    talk.release('2');
    expect(await answer).toEqual({ text: '2' });
    expect(await Promise.race([first.outcome(), 'goes on'])).toBe('goes on');
    talk.release('3');
    const error = await failing.catch((error: unknown) => error);
    expect(error).toBeInstanceOf(RunEndedError);
    expect(error).toMatchObject({ runId: first.runId, outcome: settled });
    await talk.expectNothingLeft();
  });

  test('app.run has the answer of its own run when the one that goes on did not get the event', async () => {
    let isDown = true;
    const talk = await open({
      endsOn: [Answer],
      beforeAppend: ({ name, payload }) => {
        if (isDown && name === 'say' && textOf({ payload }) === '2') {
          throw new Error('store is down');
        }
        if (name === 'm4trix:run.failed') isDown = false;
      },
    });
    const first = await talk.busyWith('1');
    const answer = talk.app.run(say('2'), { ...steer({ runId: 'second' }), until: Said });
    await talk.inLine(1);
    talk.releaseAll();
    expect(await answer).toEqual({ text: '2' });
    expect(await first.outcome()).toMatchObject({ payload: { error: { kind: 'store-error' } } });
    expect(talk.runsStored()).toEqual([first.runId, 'second']);
    await talk.expectNothingLeft();
  });

  test('app.run that is given up only stops to wait once a run has its event', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const controller = new AbortController();
    const steering = { ...steer({ signal: controller.signal }), until: Answer };
    const answer = talk.app.run(say('2'), steering).catch((error: unknown) => error);
    await talk.inLine(1);
    talk.release('1');
    await vi.waitFor(() => expect(talk.heard).toEqual(['1', '2']));
    controller.abort(new Error('no time left'));
    expect(await answer).toMatchObject({ message: 'no time left' });
    talk.release('2');
    expect(await first.outcome()).toMatchObject(settled);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'say 2', 'said 2', 'completed']);
    await talk.expectNothingLeft();
  });

  test('what it has of a run of its own holds only for one that starts with it', async () => {
    const talk = await open();
    await talk.busyWith('1');
    const controller = new AbortController();
    const steering = talk.app.start(say('2'), steer({ maxEvents: 1, signal: controller.signal }));
    await talk.inLine(1);
    talk.release('1');
    const run = await steering;
    // The run is not its own, so nothing that was to stop it does.
    controller.abort();
    talk.release('2');
    expect(await run.outcome()).toMatchObject(settled);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'say 2', 'said 2', 'completed']);

    const own = await talk.app.start(say('3'), steer({ maxEvents: 1 }));
    talk.release('3');
    expect(await own.outcome()).toMatchObject({ status: 'failed' });
    await talk.expectNothingLeft();
  });

  test('goes to another run that begins first in the conversation', async () => {
    const talk = await open({ endsOn: [Never] });
    talk.releaseAll();
    await talk.app.start(say('x'), { contextId: 'other' });
    // Two that came at the same time: the second one steers the first.
    const [one, two] = await Promise.all([
      talk.app.start(say('1'), steer()),
      talk.app.start(say('2'), steer()),
    ]);
    expect(two.runId).toBe(one.runId);
  });

  // It holds up what one process does with those in its line.
  test.skipIf(areTalksShared())(
    'those that wait keep their order from one run to the next',
    async () => {
      const { gate, reach, open: letGo } = createGates();
      const got: string[] = [];
      const helper = Agent.of('helper')
        .listensTo([Note])
        .logic(async ({ triggerEvent, signal }) => {
          const { text } = triggerEvent.payload;
          got.push(text);
          const stopped = new Promise((resolve) => signal.addEventListener('abort', resolve));
          if (text === '0') await Promise.race([stopped, gate('0')]);
        });
      const talk = await open({ agents: [helper] });
      // Who keeps the places takes its time to say that the first one has to wait again.
      const places = talk.network.getRunPlaces();
      const { claim } = places;
      vi.spyOn(places, 'claim').mockImplementation((request) => {
        const place = claim(request);
        const { open: ask } = place;
        const isFirst = textOf(request.event) === '1';
        const askSlowly: typeof ask = async (...asked) => {
          const answer = await ask(...asked);
          if (isFirst) await gate('asked');
          return answer;
        };
        // It has to ask: it does not know that a run goes on here.
        return Object.assign(place, {
          open: askSlowly,
          ...(isFirst && { busyWith: () => undefined }),
        });
      });
      const principal = { id: 'ann' };
      const first = await talk.app.start(note('0'), { contextId, principal });
      await reach('0');
      const next = talk.app.start(say('next'), { contextId, principal });
      const texts = ['1', '2', '3', '4'];
      const steering = texts.map((text) => talk.app.start(note(text), steer({ principal })));
      const key = storeKeyOf({ contextId, principalId: 'ann' });
      await vi.waitFor(() => {
        expect(talk.network.getRunPlaces().waitingIn(key)).toHaveLength(5);
      });
      await first.cancel();
      const { runId } = await next;
      await reach('asked');
      await vi.waitFor(() => expect(talk.heard).toEqual(['next']));
      expect(got).toEqual(['0']);
      letGo('asked');
      expect((await Promise.all(steering)).map((run) => run.runId)).toEqual(texts.map(() => runId));
      await vi.waitFor(() => expect(got).toEqual(['0', ...texts]));
      talk.releaseAll();
      await talk.expectNothingLeft();
    },
  );

  test('up to 100 events wait in a conversation, one more is refused', async () => {
    const talk = await open();
    await talk.busyWith('0');
    const waiting = Array.from({ length: 100 }, (_, i) => talk.app.start(say(`${i}`), steer()));
    await talk.inLine(100);
    await expect(talk.app.start(say('!'), steer())).rejects.toThrow(ConversationBusyError);
    talk.releaseAll();
    await Promise.all(waiting);
    await talk.expectNothingLeft();
  });

  test('a metric says how long it waited', async () => {
    const talk = await open();
    await talk.busyWith('1');
    const steering = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    talk.releaseAll();
    await steering;
    const waits = talk.metrics.filter(({ name }) => name === 'm4trix.run.wait.duration_ms');
    expect(waits).toMatchObject([{ attributes: { whenBusy: 'steer' } }]);
  });

  test('a run begun in another one never steers: it is one of its own', async () => {
    const child = Agent.of('child')
      .listensTo([Say])
      .emits([Note, Said])
      .logic(async ({ triggerEvent, emit, run }) => {
        if (triggerEvent.payload.text === '1') {
          const got = await run(Note.make({ text: 'sub' }), {
            ...{ contextId: 'other', until: Answer },
            whenBusy: 'steer',
          });
          emit(Said.make({ text: got.text }));
        }
      });
    const worker = Agent.of('worker')
      .listensTo([Note])
      .emits([Answer])
      .logic(async ({ triggerEvent, emit }) => {
        emit(Answer.make({ text: triggerEvent.payload.text }));
      });
    const talk = await open({ ...only(child, worker) });
    const run = await talk.app.start(say('1'), { contextId });
    expect(await run.outcome()).toMatchObject(settled);
    expect(talk.runsStored()).toHaveLength(2);
    expect(talk.log()).toContain('said sub');
    await talk.expectNothingLeft();
  });
});

describe('ctx.inbox', () => {
  test('takes what waits for the agent, in order, and only once', async () => {
    const { gate, reach, open: letGo } = createGates();
    const taken: string[][] = [];
    const handled: string[] = [];
    const Texts = ContextFold.of('texts')
      .initial((): string[] => [])
      .on(Say, (state, { payload }) => [...state, payload.text]);
    const seen: ReadonlyArray<string>[] = [];
    const writer = Agent.of('writer')
      .listensTo([Say, Note])
      .emits([Said])
      .folds([Texts])
      .logic(async ({ triggerEvent, emit, inbox, folds }) => {
        handled.push(textOf(triggerEvent));
        if (textOf(triggerEvent) !== '1') return;
        for (const step of ['a', 'b', 'c']) {
          await gate(step);
          taken.push(inbox.take().map(textOf));
          emit(Said.make({ text: step }));
          seen.push(await folds.texts());
        }
      });
    const talk = await open(only(writer));
    const first = await talk.app.start(say('1'), { contextId });
    await reach('a');
    const steering = [say('2'), note('3'), say('4')].map((event) => talk.app.start(event, steer()));
    await talk.inLine(3);
    expect(talk.log()).toEqual(['say 1']);
    letGo('a');
    const runs = await Promise.all(steering);
    expect(runs.map(({ runId }) => runId)).toEqual([first.runId, first.runId, first.runId]);
    await reach('b');
    letGo('b');
    await reach('c');
    const last = talk.app.start(say('5'), steer());
    await talk.inLine(1);
    letGo('c');
    expect(await (await last).outcome()).toMatchObject(settled);

    expect(taken).toEqual([['2', '3', '4'], [], ['5']]);
    expect(handled).toEqual(['1']);
    // Where they were read, in order with what the agent says next. So a fold has them once.
    expect(talk.log()).toEqual([
      ...['say 1', 'say 2', 'note 3', 'say 4', 'said a', 'said b', 'say 5', 'said c'],
      'completed',
    ]);
    expect(seen).toEqual([
      ['1', '2', '4'],
      ['1', '2', '4'],
      ['1', '2', '4', '5'],
    ]);
    await talk.expectNothingLeft();
  });

  test('takes events of the run that wait for the agent, too', async () => {
    const { gate, reach, open: letGo } = createGates();
    const taken: Envelope[] = [];
    const handled: string[] = [];
    const writer = Agent.of('writer')
      .listensTo([Say, Note])
      .logic(async ({ triggerEvent, inbox }) => {
        handled.push(textOf(triggerEvent));
        if (textOf(triggerEvent) !== '1') return;
        await gate('a');
        taken.push(...inbox.take([Note]));
      });
    const other = Agent.of('other')
      .listensTo([Say])
      .emits([Note])
      .logic(async ({ triggerEvent, emit }) => {
        if (textOf(triggerEvent) === '1') emit(note('from the run'));
      });
    const talk = await open(only(writer, other));
    const run = await talk.app.start(say('1'), { contextId });
    await reach('a');
    await vi.waitFor(() => expect(talk.log()).toContain('note from the run'));
    // The other agent has time for it, so it is in the log at once.
    await talk.app.start(say('2'), steer());
    const steering = talk.app.start(note('3'), steer());
    await talk.inLine(1);
    letGo('a');
    await steering;
    expect(await run.outcome()).toMatchObject(settled);
    expect(taken.map(textOf)).toEqual(['from the run', '3']);
    expect(taken[1]?.meta).toMatchObject({ runId: run.runId, contextId, depth: 0 });
    // The one it left is its next.
    expect(handled).toEqual(['1', '2']);
    expect(talk.log()).toEqual(['say 1', 'note from the run', 'say 2', 'note 3', 'completed']);
    await talk.expectNothingLeft();
  });

  test('another agent that listens gets what one has taken as ever', async () => {
    const { gate, reach, reached, open: letGo } = createGates();
    const taken: string[] = [];
    const one = Agent.of('one')
      .listensTo([Say])
      .logic(async ({ triggerEvent, inbox }) => {
        await gate(`one ${triggerEvent.payload.text}`);
        taken.push(...inbox.take().map(textOf));
      });
    const two = Agent.of('two')
      .listensTo([Say])
      .logic(({ triggerEvent }) => gate(`two ${triggerEvent.payload.text}`));
    const talk = await open(only(one, two));
    const run = await talk.app.start(say('1'), { contextId });
    await reach('one 1');
    await reach('two 1');
    const steering = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    letGo('one 1');
    await steering;
    expect(taken).toEqual(['2']);
    letGo('two 1');
    await reach('two 2');
    letGo('two 2');
    await run.outcome();
    expect(reached).toEqual(['one 1', 'two 1', 'two 2']);
    expect(talk.log()).toEqual(['say 1', 'say 2', 'completed']);
    await talk.expectNothingLeft();
  });

  describe('takes what comes into the run because another agent has time for it', () => {
    /** `reader` has nothing to do. `writer` does what the test says while the store is held up. */
    const openWithReader = async (
      atWork: (own: {
        readonly take: () => string[];
        readonly has: () => boolean;
        readonly tell: (text: string) => void;
      }) => Promise<void> | void,
      isRefused: (text: string) => boolean = () => false,
    ) => {
      const { gate, reach, reached, open: letGo } = createGates();
      const heard: string[] = [];
      const listener = (id: string) => Agent.of(id).listensTo([Say]).emits([Note]);
      const reader = listener('reader').logic(async ({ triggerEvent }) => {
        heard.push(`reader ${textOf(triggerEvent)}`);
      });
      const writer = listener('writer').logic(async ({ triggerEvent, inbox, emit }) => {
        const text = textOf(triggerEvent);
        heard.push(`writer ${text}`);
        if (text !== '1') return;
        await gate('writer');
        await atWork({
          take: () => inbox.take().map(textOf),
          has: () => inbox.has(),
          tell: (more) => emit(note(more)),
        });
      });
      const talk = await open({
        ...only(reader, writer),
        beforeAppend: async (event) => {
          if (event.name !== 'say' && event.name !== 'note') return;
          const text = textOf(event);
          // It is held up once, however often the store is asked.
          if (text !== '1' && !reached.includes(`store ${text}`)) await gate(`store ${text}`);
          if (isRefused(text)) throw new Error('the store is down');
        },
      });
      const run = await talk.app.start(say('1'), { contextId });
      await reach('writer');
      await vi.waitFor(() => expect(heard).toContain('reader 1'));
      return { ...talk, run, heard, reach, letGo };
    };

    test('while the store is asked to keep it: it is before what the agent says next', async () => {
      const seen: unknown[] = [];
      const talk = await openWithReader(({ take, has, tell }) => {
        seen.push(has(), take(), has(), take());
        tell('read');
      });
      const steering = talk.app.start(say('2'), steer());
      await talk.reach('store 2');
      expect(talk.log()).toEqual(['say 1']);
      talk.letGo('writer');
      await vi.waitFor(() => expect(seen).toEqual([true, ['2'], false, []]));
      talk.letGo('store 2');
      await talk.reach('store read');
      talk.letGo('store read');
      expect((await steering).runId).toBe(talk.run.runId);
      expect(await talk.run.outcome()).toMatchObject(settled);
      expect(talk.log()).toEqual(['say 1', 'say 2', 'note read', 'completed']);
      // Each of them had it once.
      expect([...talk.heard].sort()).toEqual(['reader 1', 'reader 2', 'writer 1']);
      await talk.expectNothingLeft();
    });

    test('while it waits behind other events: it is where the agent took it', async () => {
      const seen: unknown[] = [];
      let goOn = (): void => {};
      const talk = await openWithReader(async ({ take, has, tell }) => {
        tell('a');
        await new Promise<void>((resolve) => {
          goOn = resolve;
        });
        tell('b');
        seen.push(has(), take(), has());
        tell('c');
      });
      talk.letGo('writer');
      await talk.reach('store a');
      const steering = talk.app.start(say('2'), steer());
      // It is in the queue of the run, so nobody else may have it.
      await talk.inLine(1);
      goOn();
      await vi.waitFor(() => expect(seen).toEqual([true, ['2'], false]));
      for (const text of ['a', 'b', '2', 'c']) {
        await talk.reach(`store ${text}`);
        talk.letGo(`store ${text}`);
      }
      expect((await steering).runId).toBe(talk.run.runId);
      expect(await talk.run.outcome()).toMatchObject(settled);
      expect(talk.log()).toEqual(['say 1', 'note a', 'note b', 'say 2', 'note c', 'completed']);
      expect([...talk.heard].sort()).toEqual(['reader 1', 'reader 2', 'writer 1']);
      await talk.expectNothingLeft();
    });

    test('when the store refuses it, the run fails and it begins the next one', async () => {
      let refused = 0;
      const taken: string[] = [];
      const talk = await openWithReader(
        ({ take }) => void taken.push(...take()),
        (text) => {
          const isDown = text === '2' && refused < 3;
          if (isDown) refused += 1;
          return isDown;
        },
      );
      const steering = talk.app.start(say('2'), steer({ runId: 'next' }));
      await talk.reach('store 2');
      talk.letGo('writer');
      await vi.waitFor(() => expect(taken).toEqual(['2']));
      talk.letGo('store 2');
      expect(await talk.run.outcome()).toMatchObject({ status: 'failed' });
      const next = await steering;
      expect(next.runId).toBe('next');
      expect(await next.outcome()).toMatchObject(settled);
      expect(talk.heard.filter((it) => it.endsWith('2')).sort()).toEqual(['reader 2', 'writer 2']);
      await talk.expectNothingLeft();
    });
  });

  test('says whether something waits, and leaves it where it is', async () => {
    const { gate, reach, open: letGo } = createGates();
    const seen: boolean[] = [];
    const writer = Agent.of('writer')
      .listensTo([Say, Note])
      .logic(async ({ inbox, signal }) => {
        const look = () => seen.push(inbox.has(), inbox.has([Say]), inbox.has([Note]));
        look();
        await gate(`${seen.length}`);
        look();
        if (seen.length === 6) inbox.take();
        look();
        if (signal.aborted) return;
        signal.addEventListener('abort', look);
      });
    const talk = await open({ ...only(writer), endsOn: [Never] });
    const run = await talk.app.start(say('1'), { contextId });
    await reach('3');
    const steering = talk.app.start(note('2'), steer());
    await talk.inLine(1);
    letGo('3');
    expect((await steering).runId).toBe(run.runId);
    expect(seen).toEqual([...[false, false, false], ...[true, false, true], false, false, false]);
    expect(talk.log()).toEqual(['say 1', 'note 2']);
  });

  test('gives an aggregator all that has come meanwhile, so it works once for it', async () => {
    const { gate, reach, open: letGo } = createGates();
    const batches: string[][] = [];
    const scout = Agent.of('scout')
      .listensTo([Say])
      .emits([Note])
      .logic(async ({ triggerEvent, emit }) => {
        for (const text of triggerEvent.payload.text.split(' ')) emit(note(text));
      });
    const aggregator = Agent.of('aggregator')
      .listensTo([Note])
      .emits([Answer])
      .logic(async ({ triggerEvent, inbox, emit }) => {
        await gate(`batch ${batches.length}`);
        const batch = [triggerEvent, ...inbox.take()].map(textOf);
        batches.push(batch);
        emit(Answer.make({ text: batch.join('+') }));
      });
    const talk = await open(only(scout, aggregator));
    const run = await talk.app.start(say('a b c d'), { contextId });
    await reach('batch 0');
    await vi.waitFor(() => expect(talk.log()).toHaveLength(5));
    letGo('batch 0');
    expect(await run.outcome()).toMatchObject(settled);
    expect(batches).toEqual([['a', 'b', 'c', 'd']]);
    expect(talk.log().slice(-2)).toEqual(['answer a+b+c+d', 'completed']);
    await talk.expectNothingLeft();
  });

  test('of an agent that handles several at once: each event is for one of its invocations', async () => {
    const { gate, reached, open: letGo } = createGates();
    const taken: string[] = [];
    const helper = Agent.of('helper')
      .listensTo([Note])
      .parallel(3)
      .logic(async ({ triggerEvent, inbox }) => {
        const { text } = triggerEvent.payload;
        await gate(text);
        taken.push(...inbox.take().map((event) => `${text} took ${textOf(event)}`));
        await gate(`${text} again`);
        taken.push(...inbox.take().map((event) => `${text} then took ${textOf(event)}`));
      });
    const talk = await open(only(helper));
    const starting = ['1', '2', '3', '4', '5'].map((text) => talk.app.start(note(text), steer()));
    await vi.waitFor(() => expect(reached).toEqual(['1', '2', '3']));
    await talk.inLine(2);
    letGo('1');
    letGo('2');
    await vi.waitFor(() => expect(reached).toHaveLength(5));
    starting.push(talk.app.start(note('6'), steer()));
    await talk.inLine(1);
    letGo('3');
    await vi.waitFor(() => expect(reached).toHaveLength(6));
    for (const text of ['1', '2', '3']) letGo(`${text} again`);
    const runs = await Promise.all(starting);
    expect(new Set(runs.map(({ runId }) => runId)).size).toBe(1);
    await runs[0]?.outcome();
    expect(taken).toEqual(['1 took 4', '1 took 5', '3 took 6']);
    expect(reached).toHaveLength(6);
    await talk.expectNothingLeft();
  });

  test('an answer it is asked for is what it emits, whatever it takes meanwhile', async () => {
    const { gate, reach, open: letGo } = createGates();
    const answers: string[] = [];
    const asker = Agent.of('asker')
      .listensTo([Say])
      .emits([Note])
      .logic(async ({ triggerEvent, ask }) => {
        const answer = await ask(note(triggerEvent.payload.text), Answer);
        answers.push(answer.text);
      });
    const answerer = Agent.of('answerer')
      .listensTo([Note])
      .emits([Answer])
      .logic(async ({ triggerEvent, inbox, emit }) => {
        await gate(triggerEvent.payload.text);
        const all = [triggerEvent, ...inbox.take()].map(textOf);
        emit(Answer.make({ text: all.join('+') }));
      });
    const talk = await open(only(asker, answerer));
    const run = await talk.app.start(say('1'), { contextId });
    await reach('1');
    const steering = talk.app.start(note('2'), steer());
    await talk.inLine(1);
    letGo('1');
    await steering;
    expect(await run.outcome()).toMatchObject(settled);
    expect(answers).toEqual(['1+2']);
    await talk.expectNothingLeft();
  });

  test('has no question of another agent: each comes as an event of its own', async () => {
    const { gate, reach, open: letGo } = createGates();
    const handled: string[] = [];
    const seen: unknown[] = [];
    const answers: string[] = [];
    const asker = Agent.of('asker')
      .listensTo([Say])
      .emits([Note])
      .logic(async ({ ask }) => {
        const asked = ['1', '2', '3'].map((text) => ask(note(text), Answer));
        answers.push(...(await Promise.all(asked)).map(({ text }) => text));
      });
    const answerer = Agent.of('answerer')
      .listensTo([Note])
      .emits([Answer])
      .logic(async ({ triggerEvent, inbox, emit }) => {
        const { text } = triggerEvent.payload;
        handled.push(text);
        if (text === '1') {
          await gate('asked');
          seen.push(inbox.has(), inbox.has([Note]), inbox.take(), inbox.take([Note]));
          await gate('steered');
          seen.push(inbox.has());
        }
        const all = [triggerEvent, ...inbox.take()].map(textOf);
        emit(Answer.make({ text: all.join('+') }));
      });
    const talk = await open(only(asker, answerer));
    const run = await talk.app.start(say('go'), { contextId });
    await reach('asked');
    await vi.waitFor(() => expect(talk.log()).toEqual(['say go', 'note 1', 'note 2', 'note 3']));
    letGo('asked');
    await reach('steered');
    const steering = talk.app.start(note('4'), steer());
    await talk.inLine(1);
    letGo('steered');
    await steering;
    expect(await run.outcome()).toMatchObject(settled);
    expect(seen).toEqual([false, false, [], [], true]);
    expect(handled).toEqual(['1', '2', '3']);
    expect(answers).toEqual(['1+4', '2', '3']);
    await talk.expectNothingLeft();
  });

  test('is empty after a stop, and what waits begins a run', async () => {
    const { gate, reach, open: letGo } = createGates();
    const taken: string[] = [];
    const writer = Agent.of('writer')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, signal, emit }) => {
        const { text } = triggerEvent.payload;
        if (text !== '1') return emit(Said.make({ text }));
        const stopped = new Promise((resolve) => signal.addEventListener('abort', resolve));
        await Promise.race([stopped, gate('a')]);
        await gate('stopped');
        taken.push(...inbox.take().map(textOf));
        emit(Said.make({ text: 'last word' }));
      });
    const talk = await open(only(writer));
    const first = await talk.app.start(say('1'), { contextId });
    await reach('a');
    const steering = talk.app.start(say('2'), steer({ runId: 'second' }));
    await talk.inLine(1);
    const stopping = first.cancel();
    await reach('stopped');
    letGo('stopped');
    expect(await stopping).toBe(true);
    const second = await steering;
    expect(second.runId).toBe('second');
    expect(await second.outcome()).toMatchObject(settled);
    expect(taken).toEqual([]);
    expect(talk.log()).toEqual([
      ...['say 1', 'said last word', 'cancelled'],
      ...['say 2', 'said 2', 'completed'],
    ]);
    await talk.expectNothingLeft();
  });

  test('what an agent takes while its run ends begins the next one', async () => {
    const { gate, reach, open: letGo } = createGates();
    const taken: string[] = [];
    const writer = Agent.of('writer')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, emit }) => {
        const { text } = triggerEvent.payload;
        if (text === '1') await gate('a');
        emit(Said.make({ text }));
        // `said` ends the run, but the store has not taken it yet.
        taken.push(...inbox.take().map(textOf));
      });
    const talk = await open({ ...only(writer), endsOn: [Said] });
    await talk.app.start(say('1'), { contextId });
    await reach('a');
    const steering = talk.app.start(say('2'), steer({ runId: 'second' }));
    await talk.inLine(1);
    letGo('a');
    const second = await steering;
    expect(second.runId).toBe('second');
    expect(await second.outcome()).toMatchObject({ payload: { event: 'said' } });
    expect(taken).toEqual(['2']);
    expect(talk.log()).toEqual([
      ...['say 1', 'said 1', 'completed'],
      ...['say 2', 'said 2', 'completed'],
    ]);
    await talk.expectNothingLeft();
  });

  test('is not there in a tool', async () => {
    const peek = Tool.of({ name: 'peek', description: 'Looks for an inbox' })
      .define((context) => 'inbox' in context)
      .bind({ layers: {}, emit: () => {} });
    expect(await peek.execute({})).toBe(false);
  });
});

describe('who follows the conversation', () => {
  const queued = 'm4trix:run.queued';

  test('is told that an event waits, and then has it in the run that took it', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const inTime = collect(talk.app.events({ contextId }));
    // One that takes its time has the same: the word that an event waits is before the event itself.
    const late = talk.app.events({ contextId })[Symbol.asyncIterator]();
    const all = [late.next()];
    const steering = talk.app.start(say('2'), steer({ runId: 'second' }));
    await talk.inLine(1);
    const ofLast = talk.app.start(say('3'), steer({ runId: 'third' }));
    await talk.inLine(2);
    talk.releaseAll();
    await Promise.all([(await steering).outcome(), (await ofLast).outcome()]);

    const completed = 'm4trix:run.completed';
    for (let i = 0; i < 8; i++) all.push(late.next());
    const seenLate = (await Promise.all(all)).map(({ value }) => value as Envelope);
    await late.return?.();
    await talk.expectNothingLeft();
    await talk.app.stop();
    const seen = await inTime;
    if (!areTalksShared()) {
      expect(names(seen)).toEqual([
        ...[queued, queued, 'said', 'say', queued, 'said', 'say', 'said', completed],
      ]);
    }
    for (const events of [seen, seenLate]) {
      expect(names(events).filter((name) => name !== queued)).toEqual([
        ...['said', 'say', 'said', 'say', 'said', completed],
      ]);
      // What an agent makes of it does not.
      expect(events.filter(({ meta }) => meta.sentAs).map(({ name }) => name)).toEqual([
        'say',
        'say',
      ]);
      const words = events.filter(({ name }) => name === queued);
      // That the third one moves up may be over by the time that another process knows of it.
      expect(words.map(({ meta }) => meta.runId).slice(0, areTalksShared() ? 2 : 3)).toEqual(
        ['second', 'third', 'third'].slice(0, areTalksShared() ? 2 : 3),
      );
      for (const word of words) {
        const at = events.findIndex(({ meta }) => meta.eventId === word.meta.causationId);
        // It says which run it was sent for.
        const meta = { runId: first.runId, sentAs: word.meta.runId };
        expect(events[at]).toMatchObject({ name: 'say', meta });
        expect(events.indexOf(word)).toBeLessThan(at);
      }
    }
  });

  test('has everything once over several runs, also when it comes back in between', async () => {
    const ender = Agent.of('ender')
      .listensTo([Note])
      .logic(async ({ complete }) => complete());
    const talk = await open({ agents: [ender] });
    await talk.busyWith('1');
    const isLast = ({ name, meta }: Envelope) =>
      meta.runId === 'last' && name === 'm4trix:run.completed';
    /** Leaves after each `count` events, and comes back with the last one it has seen. */
    const readInParts = async (count: number): Promise<Array<string | undefined>> => {
      const ids: Array<string | undefined> = [];
      let after = (talk.stored[0] as Envelope).meta;
      for (;;) {
        let left = count;
        for await (const event of talk.app.events({ contextId }, { after })) {
          if (event.name === queued) continue;
          after = event.meta;
          ids.push(after.eventId);
          if (isLast(event)) return ids;
          left -= 1;
          if (left === 0) break;
        }
        if (left === count) throw new Error('The conversation is over');
      }
    };
    const reading = [1, 2, 3, 5].map(readInParts);
    const starting = [
      ...['2', '3'].map((text) => talk.app.start(say(text), steer())),
      talk.app.start(note('ends the first run'), steer()),
      talk.app.start(say('4'), { contextId }),
      talk.app.start(note('ends the next one'), steer()),
      talk.app.start(say('5'), steer()),
      talk.app.start(say('6'), { contextId, runId: 'last' }),
    ];
    talk.releaseAll();
    await Promise.all(starting);
    await talk.expectNothingLeft();
    expect([...talk.heard].sort()).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(talk.runsStored().length).toBeGreaterThanOrEqual(3);
    const ids = talk.stored.slice(1).map(({ meta }) => meta.eventId);
    for (const seen of await Promise.all(reading)) expect(seen).toEqual(ids);
  });
});

describe('steering and what goes wrong', () => {
  test('an event that is stopped while it waits is not in the conversation', async () => {
    const talk = await open();
    const { app, busyWith, inLine } = talk;
    const first = await busyWith('1');
    const controller = new AbortController();
    const byId = app.start(say('2'), steer({ runId: 'second' }));
    const bySignal = app.start(say('3'), steer({ signal: controller.signal }));
    await inLine(2);
    expect(await app.cancel('second')).toBe(true);
    controller.abort();
    expect(await (await byId).outcome()).toMatchObject(cancelled('requested'));
    expect(await (await bySignal).outcome()).toMatchObject(cancelled('client-abort'));
    talk.releaseAll();
    expect(await first.outcome()).toMatchObject(settled);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'completed']);
    expect(talk.traced.begun).toEqual([first.runId]);
    await talk.expectNothingLeft();
  });

  test("with 'interrupt' it is stopped like all that wait, and its event is kept", async () => {
    const talk = await open();
    const { app, busyWith, inLine } = talk;
    const first = await busyWith('1');
    const steering = app.start(say('2'), steer());
    await inLine(1);
    const third = await app.start(say('3'), { contextId, whenBusy: 'interrupt' });
    expect(await (await steering).outcome()).toMatchObject(cancelled('interrupted'));
    expect(await first.outcome()).toMatchObject(cancelled('interrupted'));
    // One that comes later is for the run that has begun.
    await vi.waitFor(() => expect(talk.atWork).toContain('3'));
    const fourth = app.start(say('4'), steer());
    await inLine(1);
    talk.releaseAll();
    expect((await fourth).runId).toBe(third.runId);
    expect(await third.outcome()).toMatchObject(settled);
    expect(talk.log().filter((entry) => entry.startsWith('say'))).toEqual([
      ...['say 1', 'say 2', 'say 3', 'say 4'],
    ]);
    expect(talk.heard).not.toContain('2');
    await talk.expectNothingLeft();
  });

  // Between processes it goes on in the other one: see `steer-elsewhere`.
  test.skipIf(areTalksShared())('app.stop() stops those that wait', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const steering = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    const stopping = talk.app.stop({ drain: '5 seconds' });
    expect(await (await steering).outcome()).toMatchObject(cancelled('shutdown'));
    talk.releaseAll();
    await stopping;
    expect(await first.outcome()).toMatchObject(settled);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'completed']);
    await talk.expectNothingLeft();
  });

  test('when the store does not take it, its run fails and it begins the next one', async () => {
    let failures = 0;
    const talk = await open({
      beforeAppend: ({ name, payload }) => {
        if (name === 'say' && textOf({ payload }) === '2' && failures < 3) {
          failures++;
          throw new Error('store is down');
        }
      },
    });
    const first = await talk.busyWith('1');
    const steering = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    talk.releaseAll();
    const second = await steering;
    expect(await first.outcome()).toMatchObject({ payload: { error: { kind: 'store-error' } } });
    expect(second.runId).not.toBe(first.runId);
    expect(await second.outcome()).toMatchObject(settled);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'failed', 'say 2', 'said 2', 'completed']);
    await talk.expectNothingLeft();
  });

  test('one that is over a limit of the run begins the next one', async () => {
    const talk = await open();
    const first = await talk.busyWith('1', { maxEvents: 2 });
    const steering = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    talk.releaseAll();
    const second = await steering;
    expect(await first.outcome()).toMatchObject({ payload: { error: { limit: 'events' } } });
    expect(second.runId).not.toBe(first.runId);
    expect(await second.outcome()).toMatchObject(settled);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'failed', 'say 2', 'said 2', 'completed']);
    await talk.expectNothingLeft();
  });

  test('a run that has used up its budget takes none: it begins the next one', async () => {
    const { reached, gate, reach, open: let_ } = createGates();
    const inboxes: string[][] = [];
    const worker = Agent.of('worker')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, emit, reportUsage }) => {
        const { text } = triggerEvent.payload;
        if (text !== '1') return;
        await gate('spend');
        expect(inbox.has()).toBe(true);
        reportUsage({ inputTokens: 10, outputTokens: 1 });
        expect(inbox.has()).toBe(false);
        inboxes.push(inbox.take().map(textOf));
        // It is paid for, so it counts.
        emit(Said.make({ text }));
      });
    const talk = await open({ ...only(worker), endsOn: [Said], start: { maxTokens: 10 } });
    const first = await talk.app.start(say('1'), { contextId });
    await reach('spend');
    const starting = talk.app.start(say('2'), steer({ runId: 'r2', until: Never }));
    await talk.inLine(1);
    let_('spend');
    const second = await starting;

    expect(reached).toEqual(['spend']);
    expect(inboxes).toEqual([[]]);
    expect(await first.outcome()).toMatchObject({ status: 'completed' });
    expect(second.runId).toBe('r2');
    await vi.waitFor(() => expect(talk.log()).toEqual(['say 1', 'said 1', 'completed', 'say 2']));
  });

  test('one on its way into a run that uses up its budget begins the next one', async () => {
    const { gate, reach, open: let_ } = createGates();
    const heard: string[] = [];
    const worker = Agent.of('worker')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, emit, reportUsage }) => {
        const { text } = triggerEvent.payload;
        if (text !== '1') return;
        await gate('work');
        emit(Said.make({ text }));
        await gate('spend');
        reportUsage({ inputTokens: 10, outputTokens: 1 });
      });
    // It has nothing to do, so it gets what comes at once.
    const helper = Agent.of('helper')
      .listensTo([Note])
      .logic(async ({ triggerEvent }) => void heard.push(textOf(triggerEvent)));
    const talk = await open({
      ...only(worker, helper),
      start: { maxTokens: 10 },
      beforeAppend: ({ name }) => (name === 'said' ? gate('store') : undefined),
    });
    const first = await talk.app.start(say('1'), { contextId });
    await reach('work');
    let_('work');
    await reach('spend');
    await reach('store');
    // The run has something to store before it.
    const starting = talk.app.start(note('2'), steer({ runId: 'r2' }));
    await vi.waitFor(() => {
      const [waiting] = talk.network.getRunPlaces().steerersIn(storeKeyOf({ contextId }));
      expect(waiting?.isMoving(first.runId)).toBe(true);
    });
    let_('spend');
    await new Promise((resolve) => setImmediate(resolve));
    let_('store');

    expect((await starting).runId).toBe('r2');
    expect(await first.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'limit-exceeded', limit: 'tokens' } },
    });
    expect(await (await starting).outcome()).toEqual(settled);
    expect(heard).toEqual(['2']);
    expect(talk.log()).toEqual(['say 1', 'said 1', 'failed', 'note 2', 'completed']);
  });

  // Between processes it is the store that says who was first: `steer-elsewhere` has both cases.
  test.skipIf(areTalksShared())(
    'to stop one while it is stored in a run is too late, and stops nothing',
    async () => {
      const { gate, reach, open: letGo } = createGates();
      const talk = await open({
        beforeAppend: async ({ name, payload }) => {
          if (name === 'say' && textOf({ payload }) === '2') await gate('stored');
        },
      });
      const first = await talk.busyWith('1');
      const steering = talk.app.start(say('2'), steer({ runId: 'second' }));
      await talk.inLine(1);
      talk.release('1');
      await reach('stored');
      const stopping = talk.app.cancel('second');
      letGo('stored');
      expect(await stopping).toBe(false);
      expect((await steering).runId).toBe(first.runId);
      talk.releaseAll();
      expect(await first.outcome()).toMatchObject(settled);
      expect(talk.heard).toEqual(['1', '2']);
      await talk.expectNothingLeft();
    },
  );

  test('to stop its run while it is stored there loses nothing', async () => {
    const { gate, reach, open: letGo } = createGates();
    const talk = await open({
      beforeAppend: async ({ name, payload }) => {
        if (name === 'say' && textOf({ payload }) === '2') await gate('stored');
      },
    });
    const first = await talk.busyWith('1');
    const steering = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    talk.release('1');
    await reach('stored');
    const stopping = first.cancel();
    letGo('stored');
    expect(await stopping).toBe(true);
    // It is in that run, which was stopped before an agent began with it.
    const second = await steering;
    expect(second.runId).toBe(first.runId);
    expect(await second.outcome()).toMatchObject(cancelled('requested'));
    expect(talk.log()).toEqual(['say 1', 'said 1', 'say 2', 'cancelled']);
    await talk.expectNothingLeft();
  });

  // The process of a run does not know who asks for its outcome in another one.
  test.skipIf(areTalksShared())(
    'a failure of the run is not logged when only who steered asks how it ends',
    async () => {
      const { gate, reach, open: letGo } = createGates();
      const failing = Agent.of('failing')
        .listensTo([Say])
        .logic(async ({ triggerEvent }) => {
          if (triggerEvent.payload.text === '1') return gate('a');
          throw new Error('no');
        });
      const talk = await open(only(failing));
      const error = vi.fn();
      vi.spyOn(talk.network.getLogger(), 'error').mockImplementation(error);
      const first = talk.app.start(say('1'), { contextId });
      await reach('a');
      const steering = talk.app.start(say('2'), steer());
      steering.then((run) => run.outcome());
      await talk.inLine(1);
      letGo('a');
      expect(await (await steering).outcome()).toMatchObject({ status: 'failed' });
      await first;
      await talk.expectNothingLeft();
      expect(error).not.toHaveBeenCalled();
    },
  );

  test('nothing is left of it on the plane', async () => {
    const talk = await open();
    await talk.busyWith('1');
    const steering = Array.from({ length: 5 }, (_, i) => talk.app.start(say(`${i}`), steer()));
    talk.releaseAll();
    await Promise.all(steering);
    await talk.expectNothingLeft();
    expect(inspectEventPlane(talk.app.plane)).toMatchObject({
      ...{ activeRuns: 0, mailboxes: 0, outboxes: 0, pendingEvents: 0 },
    });
  });
});
