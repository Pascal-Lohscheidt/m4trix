import { Effect, Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName } from './channel.js';
import { ChildRunEnded } from './child-run-ended.js';
import { createDoors } from './detached-runs.spec-helper.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import type { StartRunOptions } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import { areTalksShared, createTalk, Said, Say, say } from './when-busy.spec-helper.js';

/**
 * What steers a run goes to an agent that has nothing to do: but not while somebody else is at work
 * whose answer ends the run before that agent is done, or is waited for by somebody. The message
 * would be in the history, its run would be complete, and nobody would have answered it.
 */

const contextId = 'c';
const steer = (options?: StartRunOptions): StartRunOptions => ({
  contextId,
  whenBusy: 'steer',
  ...options,
});

const text = S.Struct({ text: S.String });
const Task = AgentNetworkEvent.of('task', text);
const TaskDone = AgentNetworkEvent.of('task-done', text);
/** Nobody listens to it. */
const Note = AgentNetworkEvent.of('note', text);
/** Nobody emits it. */
const Never = AgentNetworkEvent.of('never', S.Struct({}));

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

const open = async (options: Parameters<typeof createTalk>[0]) => {
  const talk = createTalk({ hasSpeaker: false, ...options });
  const app = await talk.startApp();
  apps.push(app);
  return {
    ...talk,
    app,
    /** Waits until so many wait in the conversation. */
    inLine: (count: number) => talk.inLine(contextId, count),
    /** The name and the text of all that is stored. */
    log: (contextId = 'c') =>
      talk.stored
        .filter(({ meta }) => meta.contextId === contextId)
        .map(({ name, payload }) =>
          [name.replace(/^m4trix:(run\.)?/, ''), (payload as { text?: string }).text]
            .filter(Boolean)
            .join(' '),
        ),
  };
};

/** One agent makes a task of each `say`, at once, and the other one answers it when its door opens. */
const createChain = ({ completes = false } = {}) => {
  const doors = createDoors();
  const planner = Agent.of('planner')
    .listensTo([Say])
    .emits([Task])
    .logic(async ({ triggerEvent, emit }) => emit(Task.make(triggerEvent.payload)));
  const writer = Agent.of('writer')
    .listensTo([Task])
    .emits([Said])
    .logic(async ({ triggerEvent, emit, complete, signal }) => {
      await doors.pass(triggerEvent.payload.text, signal);
      if (signal.aborted) return;
      emit(Said.make(triggerEvent.payload));
      if (completes) complete();
    });
  return { doors, agents: [planner, writer] };
};

/** Answers several at once, each when its door opens. */
const createParallelSpeaker = () => {
  const doors = createDoors();
  const speaker = Agent.of('speaker')
    .listensTo([Say])
    .emits([Said])
    .parallel(3)
    .logic(async ({ triggerEvent, emit, signal }) => {
      await doors.pass(triggerEvent.payload.text, signal);
      if (!signal.aborted) emit(Said.make(triggerEvent.payload));
    });
  return { doors, agents: [speaker] };
};

/** One gives out tasks and says when all of them are done; the workers do them, some at once. */
const createTeam = () => {
  const doors = createDoors();
  const open = new Set<string>();
  const done: string[] = [];
  const lead = Agent.of('lead')
    .listensTo([Say, TaskDone])
    .emits([Task, Said])
    .logic(async ({ triggerEvent, emit }) => {
      const { text } = triggerEvent.payload;
      if (triggerEvent.name === 'say') {
        open.add(text);
        emit(Task.make({ text }));
        return;
      }
      open.delete(text);
      done.push(text);
      if (open.size === 0) emit(Said.make({ text: done.splice(0).join(' and ') }));
    });
  const workers = Agent.of('workers')
    .listensTo([Task])
    .emits([TaskDone])
    .parallel(3)
    .logic(async ({ triggerEvent, emit, signal }) => {
      await doors.pass(triggerEvent.payload.text, signal);
      if (!signal.aborted) emit(TaskDone.make(triggerEvent.payload));
    });
  return { doors, agents: [lead, workers] };
};

/** A way in for requests with `event`. */
const exposeWith = (app: RunningNetwork, event: typeof Note) =>
  app.expose(
    registerSSEStream({
      auth: () => ({ allowed: true }),
      triggerEvents: [event],
      whenBusy: 'steer',
    }),
  );
const requestWith = (text: string) =>
  new Request('http://test/', {
    method: 'POST',
    body: JSON.stringify({ text }),
    headers: { 'content-type': 'application/json' },
  });

const pendingIn = ({ plane }: RunningNetwork): number => inspectEventPlane(plane).pendingEvents;

const chainOf = (text: string) => [`say ${text}`, `task ${text}`, `said ${text}`];

describe('a message that comes while an answer is on its way', () => {
  test('begins a run of its own when that answer ends the run (endsOn)', async () => {
    const { doors, agents } = createChain();
    const talk = await open({ agents, endsOn: [Said] });
    await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    const starting = talk.app.start(say('2'), steer({ runId: 'second' }));
    await talk.inLine(1);
    expect(talk.log()).toEqual(['say 1', 'task 1']);
    doors.open('1');
    doors.open('2');
    const second = await starting;
    expect(second.runId).toBe('second');
    expect(await second.outcome()).toMatchObject({ payload: { event: 'said' } });
    expect(talk.log()).toEqual([...chainOf('1'), 'completed', ...chainOf('2'), 'completed']);
    await talk.expectNothingLeft();
  });

  test('the same when the run was started to wait for it (until)', async () => {
    const { doors, agents } = createChain();
    const talk = await open({ agents });
    const answers = [talk.app.run(say('1'), { contextId, until: Said })];
    await doors.reach('1');
    answers.push(talk.app.run(say('2'), { ...steer(), until: Said }));
    await talk.inLine(1);
    doors.open('1');
    doors.open('2');
    expect(await Promise.all(answers)).toEqual([{ text: '1' }, { text: '2' }]);
    expect(talk.log()).toEqual([...chainOf('1'), 'completed', ...chainOf('2'), 'completed']);
    await talk.expectNothingLeft();
  });

  test('the same when the end of a run that one of its agents has begun ends it', async () => {
    const doors = createDoors();
    const lead = Agent.of('lead')
      .listensTo([Say])
      .emits([Task])
      .logic(async ({ triggerEvent, start }) => {
        const { text } = triggerEvent.payload;
        await start(Task.make({ text }), { until: TaskDone, contextId: `job ${text}` });
      });
    const worker = Agent.of('worker')
      .listensTo([Task])
      .emits([TaskDone])
      .logic(async ({ triggerEvent, emit, signal }) => {
        await doors.pass(triggerEvent.payload.text, signal);
        if (!signal.aborted) emit(TaskDone.make(triggerEvent.payload));
      });
    const talk = await open({ agents: [lead, worker], endsOn: [ChildRunEnded] });
    await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    const starting = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    doors.open('1');
    doors.open('2');
    await (await starting).outcome();
    expect(talk.log()).toEqual([
      ...['say 1', 'child.started', 'child.ended', 'completed'],
      ...['say 2', 'child.started', 'child.ended', 'completed'],
    ]);
    await talk.expectNothingLeft();
  });

  test('an agent that handles several at once does not begin with it either', async () => {
    const { doors, agents } = createParallelSpeaker();
    const talk = await open({ agents, endsOn: [Said] });
    await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    const starting = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    doors.open('1');
    doors.open('2');
    await (await starting).outcome();
    expect(talk.log()).toEqual(['say 1', 'said 1', 'completed', 'say 2', 'said 2', 'completed']);
    await talk.expectNothingLeft();
  });

  test('who waits for the answer to it does not get that to something else', async () => {
    const { doors, agents } = createChain();
    // Nothing ends this run: it is complete when nothing is left to do.
    const talk = await open({ agents });
    const first = await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    const answer = talk.app.run(say('2'), { ...steer(), until: Said });
    await talk.inLine(1);
    doors.open('1');
    doors.open('2');
    expect(await answer).toEqual({ text: '2' });
    await first.outcome();
    expect(talk.log()).toEqual([...chainOf('1'), ...chainOf('2'), 'completed']);
    await talk.expectNothingLeft();
  });

  test('nor is a later one answered before it: that gets in once it is answered', async () => {
    const { doors, agents } = createParallelSpeaker();
    const listener = Agent.of('listener')
      .listensTo([Say])
      .logic(({ triggerEvent, signal }) =>
        doors.pass(`noted ${triggerEvent.payload.text}`, signal),
      );
    const talk = await open({ agents: [...agents, listener] });
    doors.open('1');
    doors.open('noted 1');
    const first = await talk.app.start(say('1'), { contextId, idleTimeout: '1 minute' });
    await vi.waitFor(() => expect(pendingIn(talk.app)).toBe(0));
    const answer = talk.app.run(say('2'), { ...steer(), until: Said });
    await doors.reach('2');
    doors.open('3');
    const starting = talk.app.start(say('3'), steer());
    await talk.inLine(1);
    doors.open('2');
    expect(await answer).toEqual({ text: '2' });
    expect((await starting).runId).toBe(first.runId);
    // The other one is still at work on the second.
    await vi.waitFor(() =>
      expect(talk.log()).toEqual(['say 1', 'said 1', 'say 2', 'said 2', 'say 3', 'said 3']),
    );
    expect(doors.reached.filter((door) => door.startsWith('noted'))).toEqual([
      'noted 1',
      'noted 2',
    ]);
    await first.cancel();
    await talk.expectNothingLeft();
  });

  // Another process is not told that: it waits for the answer itself.
  test.skipIf(areTalksShared())('or once nobody waits for that any more', async () => {
    const { doors, agents } = createParallelSpeaker();
    const talk = await open({ agents });
    doors.open('1');
    const first = await talk.app.start(say('1'), { contextId, idleTimeout: '1 minute' });
    await vi.waitFor(() => expect(pendingIn(talk.app)).toBe(0));
    const waiter = new AbortController();
    const answer = talk.app
      .run(say('2'), { ...steer({ signal: waiter.signal }), until: Said })
      .catch((error: Error) => error.message);
    await doors.reach('2');
    const third = talk.app.start(say('3'), steer());
    await talk.inLine(1);
    waiter.abort(new Error('no time left'));
    expect(await answer).toBe('no time left');
    // The second is still at work.
    await doors.reach('3');
    expect(talk.log()).toEqual(['say 1', 'said 1', 'say 2', 'say 3']);
    expect((await third).runId).toBe(first.runId);
    await first.cancel();
    await talk.expectNothingLeft();
  });

  test('one that has to wait for no answer stays behind those that came before it', async () => {
    const { doors, agents } = createChain();
    const talk = await open({ agents });
    await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    const answer = talk.app.run(say('2'), { ...steer(), until: Said });
    await talk.inLine(1);
    const starting = talk.app.start(say('3'), steer());
    await talk.inLine(2);
    for (const door of ['1', '2', '3']) doors.open(door);
    expect(await answer).toEqual({ text: '2' });
    await (await starting).outcome();
    expect(talk.log()).toEqual([...['1', '2', '3'].flatMap(chainOf), 'completed']);
    await talk.expectNothingLeft();
  });

  test('an agent at work may take it at any time, and then all who listen to it get it', async () => {
    const doors = createDoors();
    const titled: string[] = [];
    const speaker = Agent.of('speaker')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, emit, signal }) => {
        const texts = [triggerEvent.payload.text];
        await doors.pass('1', signal);
        for (const { payload } of inbox.take()) texts.push(payload.text);
        emit(Said.make({ text: texts.join(' and ') }));
      });
    const titles = Agent.of('titles')
      .listensTo([Say])
      .logic(async ({ triggerEvent }) => void titled.push(triggerEvent.payload.text));
    const talk = await open({ agents: [speaker, titles], endsOn: [Said] });
    const first = await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    await vi.waitFor(() => expect(titled).toEqual(['1']));
    const starting = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    expect(titled).toEqual(['1']);
    doors.open('1');
    expect((await starting).runId).toBe(first.runId);
    await first.outcome();
    expect(talk.log()).toEqual(['say 1', 'say 2', 'said 1 and 2', 'completed']);
    expect(titled).toEqual(['1', '2']);
    await talk.expectNothingLeft();
  });

  // It needs the plane of the run.
  test.skipIf(areTalksShared())(
    'it is sent back when something else begins at the moment it is let in',
    async () => {
      let onCheck: (() => void) | undefined;
      const isText = S.makeFilter(() => {
        onCheck?.();
        return true;
      });
      const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String.check(isText) }));
      // Quick with a task, and not so quick with a message.
      const desk = Agent.of('desk')
        .listensTo([Message, Task])
        .emits([Said])
        .parallel(2)
        .logic(async ({ triggerEvent: { name, payload }, emit }) => {
          if (payload.text === 'open') return;
          if (name === 'message') await new Promise((resolve) => setTimeout(resolve, 20));
          emit(Said.make(payload));
        });
      const talk = await open({ agents: [desk], endsOn: [Said] });
      const { runId } = await talk.app.start(Message.make({ text: 'open' }), { contextId });
      await vi.waitFor(() => expect(pendingIn(talk.app)).toBe(0));
      const starting = talk.app.start(Message.make({ text: 'hi' }), steer());
      // It was checked when it was sent. The next time is on its way into the run.
      onCheck = () => {
        onCheck = undefined;
        const task = Task.makeBound({ runId, contextId }, { text: 'do' });
        void Effect.runPromise(talk.app.plane.publish(ChannelName('main'), task));
      };
      await (await starting).outcome();
      expect(onCheck).toBeUndefined();
      expect(talk.log()).toEqual([
        ...['message open', 'task do', 'said do', 'completed'],
        ...['message hi', 'said hi', 'completed'],
      ]);
      await talk.expectNothingLeft();
    },
  );

  test('one that waits is not tried again and again', async () => {
    let checked = 0;
    const isText = S.makeFilter(() => {
      checked++;
      return true;
    });
    const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String.check(isText) }));
    const doors = createDoors();
    const speaker = Agent.of('speaker')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, emit, signal }) => {
        await doors.pass(triggerEvent.payload.text, signal);
        emit(Said.make(triggerEvent.payload));
      });
    const reader = Agent.of('reader')
      .listensTo([Message])
      .logic(async () => {});
    const talk = await open({ agents: [speaker, reader] });
    await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    const waiting = [Said, Never].map((until) =>
      talk.app.run(Message.make({ text: until.name }), { ...steer(), until }).catch(() => 'none'),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // When it is sent, and when it is let in.
    expect(checked).toBeLessThan(10);
    doors.open('1');
    expect(await Promise.all(waiting)).toEqual(['none', 'none']);
    await talk.expectNothingLeft();
  });
});

describe('a message goes at once to an agent that has nothing to do', () => {
  test('in a run that is complete when all in it is done: nothing cuts that off', async () => {
    const { doors, agents } = createChain();
    const talk = await open({ agents });
    const first = await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    // What would end a run of its own is of no matter in this one.
    const second = await talk.app.start(say('2'), steer({ until: Said }));
    expect(second.runId).toBe(first.runId);
    await vi.waitFor(() => expect(talk.log()).toEqual(['say 1', 'task 1', 'say 2', 'task 2']));
    doors.open('1');
    doors.open('2');
    await second.outcome();
    expect(talk.log().slice(4)).toEqual(['said 1', 'said 2', 'completed']);
    await talk.expectNothingLeft();
  });

  test('so one that gives out work hears of it while others do that, unless a run ends with its answer', async () => {
    const byItself = createTeam();
    const talk = await open({ agents: byItself.agents });
    const first = await talk.app.start(say('a'), { contextId });
    await byItself.doors.reach('a');
    expect((await talk.app.start(say('b'), steer())).runId).toBe(first.runId);
    await byItself.doors.reach('b');
    byItself.doors.open('a');
    byItself.doors.open('b');
    await first.outcome();
    expect(talk.log().slice(0, 4)).toEqual(['say a', 'task a', 'say b', 'task b']);
    expect(talk.log().slice(-2)).toEqual([
      expect.stringMatching(/^said (a and b|b and a)$/),
      'completed',
    ]);
    await talk.expectNothingLeft();

    const withAnswer = createTeam();
    const other = await open({ agents: withAnswer.agents, endsOn: [Said] });
    await other.app.start(say('a'), { contextId });
    await withAnswer.doors.reach('a');
    const starting = other.app.start(say('b'), steer());
    await other.inLine(1);
    withAnswer.doors.open('a');
    withAnswer.doors.open('b');
    await (await starting).outcome();
    expect(other.log()).toEqual(
      ['a', 'b'].flatMap((it) => [
        `say ${it}`,
        `task ${it}`,
        `task-done ${it}`,
        `said ${it}`,
        'completed',
      ]),
    );
    await other.expectNothingLeft();
  });

  test('when nobody at work can give the answer that ends the run', async () => {
    const { doors, agents } = createChain();
    const talk = await open({ agents, endsOn: [Never] });
    const first = await talk.app.start(say('1'), { contextId, idleTimeout: '1 minute' });
    await doors.reach('1');
    expect((await talk.app.start(say('2'), steer())).runId).toBe(first.runId);
    await vi.waitFor(() => expect(talk.log()).toEqual(['say 1', 'task 1', 'say 2', 'task 2']));
    doors.open('1');
    doors.open('2');
    await vi.waitFor(() => expect(talk.log().slice(4)).toEqual(['said 1', 'said 2']));
    // Nor when nothing is going on.
    expect((await talk.app.start(say('3'), steer())).runId).toBe(first.runId);
    await first.cancel();
    await talk.expectNothingLeft();
  });

  test('nor does one have to wait that nobody listens to: it is only to be kept', async () => {
    const { doors, agents } = createChain();
    const talk = await open({ agents, endsOn: [Said] });
    const api = exposeWith(talk.app, Note);
    await talk.app.start(say('1'), { contextId, runId: 'first' });
    await doors.reach('1');
    const second = talk.app.start(say('2'), steer());
    await talk.inLine(1);
    await api.startRun?.({ contextId, request: requestWith('kept') });
    await vi.waitFor(() => expect(talk.log()).toEqual(['say 1', 'task 1', 'note kept']));
    expect(talk.runsStored()).toEqual(['first']);
    doors.open('1');
    doors.open('2');
    await (await second).outcome();
    await talk.expectNothingLeft();
  });

  test('complete() ends the run for that message as well: nobody can tell that it will be called', async () => {
    const { doors, agents } = createChain({ completes: true });
    const talk = await open({ agents });
    const first = await talk.app.start(say('1'), { contextId });
    await doors.reach('1');
    const second = await talk.app.start(say('2'), steer());
    expect(second.runId).toBe(first.runId);
    await vi.waitFor(() => expect(talk.log()).toHaveLength(4));
    doors.open('1');
    expect(await second.outcome()).toMatchObject({
      payload: { reason: 'agent', agentId: 'writer' },
    });
    expect(talk.log()).toEqual(['say 1', 'task 1', 'say 2', 'task 2', 'said 1', 'completed']);
    await talk.expectNothingLeft();
  });

  test('in a run that began with an event nobody listens to', async () => {
    const talk = await open({
      hasSpeaker: true,
      endsOn: [Never],
    });
    talk.releaseAll();
    const request = requestWith('kept');
    const reading = exposeWith(talk.app, Note).createStream(
      { runId: 'first', contextId, request },
      async (stream) => {
        for await (const _ of stream);
      },
    );
    await vi.waitFor(() => expect(talk.log()).toEqual(['note kept']));
    for (const text of ['1', '2']) {
      expect((await talk.app.start(say(text), steer())).runId).toBe('first');
    }
    await vi.waitFor(() =>
      expect(talk.log()).toEqual(['note kept', 'say 1', 'said 1', 'say 2', 'said 2']),
    );
    await talk.app.cancel('first');
    await reading;
    await talk.expectNothingLeft();
  });
});

describe('many messages, one answer to each', () => {
  const pause = (random: Random, most: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, random.upTo(most)));

  /** Three agents in a row, each of which takes its time: only the last one answers. */
  const row = (random: Random) => {
    const Found = AgentNetworkEvent.of('found', text);
    return [
      Agent.of('planner')
        .listensTo([Say])
        .emits([Task])
        .logic(async ({ triggerEvent, emit }) => {
          await pause(random, 3);
          emit(Task.make(triggerEvent.payload));
        }),
      Agent.of('researcher')
        .listensTo([Task])
        .emits([Found])
        .parallel(2)
        .logic(async ({ triggerEvent, emit }) => {
          await pause(random, 6);
          emit(Found.make(triggerEvent.payload));
        }),
      Agent.of('writer')
        .listensTo([Found])
        .emits([Said])
        .logic(async ({ triggerEvent, emit }) => {
          await pause(random, 6);
          emit(Said.make(triggerEvent.payload));
        }),
    ];
  };

  const WAYS = [
    { ends: 'with its answer', does: 'start' },
    { ends: 'with its answer', does: 'run' },
    { ends: 'by itself', does: 'start' },
    { ends: 'by itself', does: 'run' },
  ] as const;

  test.each(
    [1, 2, 3].flatMap((seed) => WAYS.map((way) => ({ seed, ...way }))),
  )('of a run that ends $ends, with app.$does (seed $seed)', async ({ seed, ends, does }) => {
    const random = randomFrom(seed);
    const talk = await open({
      agents: row(random),
      endsOn: ends === 'by itself' ? [] : [Said],
      beforeAppend: () => (random.chance(0.3) ? pause(random, 3) : undefined),
    });
    const messages = Array.from({ length: 40 }, (_, i) => `${i}`);
    const answers = await Promise.all(
      messages.map(async (message) => {
        await pause(random, 80);
        const options = { ...steer(), contextId: random.oneOf(['a', 'b', 'c']) };
        if (does === 'run') {
          return (await talk.app.run(say(message), { ...options, until: Said })).text;
        }
        const run = await talk.app.start(say(message), options);
        expect(await run.outcome()).toMatchObject({ status: 'completed' });
        return message;
      }),
    );
    expect(answers).toEqual(messages);
    const said = ['a', 'b', 'c'].flatMap(talk.log).filter((what) => what.startsWith('said '));
    expect(said.sort()).toEqual(messages.map((message) => `said ${message}`).sort());
    await talk.expectNothingLeft();
  });
});
