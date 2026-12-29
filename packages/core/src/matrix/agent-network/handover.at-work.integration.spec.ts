import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { ContextFold } from '../context/context-fold.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import {
  atWork,
  Done,
  Draft,
  Go,
  staff,
  timeOf,
  untilAborted,
  untilLogged,
  untilRunEnds,
  Word,
  type Work,
  wholeLog,
} from './handover.spec-helper.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, SECOND, wait, waitUntil } from './recovery.spec-helper.js';
import { NetworkStoppedError } from './run-errors.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** What an agent was in the middle of when its app stopped: it is done once, here or in the next one. */

useFakeProcesses();

/** A store that takes its time with some events, until the test says so. */
function slowStore(isSlow: (event: StoredEvent) => boolean) {
  const door = createDoor();
  const reached = createDoor();
  const store = onEachWrite(createInMemoryNetworkStore({ durable: true }), async (event, goOn) => {
    if (isSlow(event)) {
      reached.open();
      await door.opened;
    }
    return goOn();
  });
  return { servers: deployment(store), goOn: door.open, reached: reached.opened };
}
const isWord = ({ name }: StoredEvent): boolean => name === 'word';

type Wide = {
  readonly complete: () => void;
  readonly fail: (error: unknown) => void;
};
const editor = (work: Work) =>
  Agent.of('editor')
    .listensTo([Go])
    .emits([Word, Draft])
    .logic((context) => work(context as never) as Promise<void>);

/** Has time for a word at any time. */
const helper = () =>
  Agent.of('helper')
    .listensTo([Word])
    .logic(() => {});

describe('an agent at work', () => {
  it('hears from its signal why it has to stop', async () => {
    const reasons: unknown[] = [];
    const { servers, old } = await atWork(async ({ signal }) => {
      await untilAborted({ signal }).catch((reason: unknown) => reasons.push(reason));
    });
    await soon(old.app.stop());
    expect(reasons).toEqual([expect.any(NetworkStoppedError)]);
    expect(reasons).toMatchObject([{ goesOnElsewhere: true }]);
    await untilRunEnds(servers);
  });

  it('is not asked again when it was through', async () => {
    const asked: string[] = [];
    const writer = (by: string) =>
      Agent.of('writer')
        .listensTo([Go])
        .emits([Draft])
        .logic(({ emit }) => {
          asked.push(by);
          emit(Draft.make({ by }));
        });
    const servers = deployment();
    const old = await servers.start([writer('old'), staff('old', untilAborted)[1] as never]);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await untilLogged(servers, ['go', 'draft']);
    await soon(old.app.stop());
    await servers.start([writer('new'), staff('new')[1] as never]);
    await untilRunEnds(servers);
    expect(asked).toEqual(['old']);
    expect(await servers.log()).toEqual(wholeLog);
  });

  it.each([
    ['complete', ({ complete }: Wide) => complete(), ['run.completed', { reason: 'agent' }]],
    [
      'fail',
      ({ fail }: Wide) => fail(new Error('no ink')),
      ['run.failed', { error: { message: 'no ink' } }],
    ],
  ] as const)('ends the run in the next process when its %s() came too late', async (_, end, [
    name,
    payload,
  ]) => {
    const { servers, goOn, reached } = slowStore(isWord);
    const agents = () => [
      editor((context) => {
        context.emit(Word.make({ text: 'last' }));
        end(context as never);
      }),
    ];
    const old = await servers.start(agents());
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    expect(await servers.log()).toEqual(['go', 'word']);

    await servers.start(agents());
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(['go', 'word', 'run.recovered', name]);
    expect((await servers.events()).at(-1)?.payload).toMatchObject(payload);
    expect(old.error).not.toHaveBeenCalled();
  });

  it('goes over a limit in the next process when it would have done so here', async () => {
    const { servers, goOn, reached } = slowStore(isWord);
    const options = { start: { maxEvents: 3 } };
    const agents = () => [
      editor(({ emit }) => {
        for (const text of ['one', 'two', 'three']) emit(Word.make({ text }));
      }),
    ];
    const old = await servers.start(agents(), options);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    expect(await servers.log()).toEqual(['go', 'word', 'word']);
    expect(old.error).not.toHaveBeenCalled();
    await servers.start(agents(), options);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(['go', 'word', 'word', 'run.recovered', 'run.failed']);
    expect((await servers.events()).at(-1)?.payload).toMatchObject({
      error: { message: expect.stringContaining('maxEvents') },
    });
  });

  it('fails in the next process when nobody may begin it a second time', async () => {
    const paying = createDoor();
    const pay = Agent.of('pay')
      .listensTo([Go])
      .afterCrash('fail')
      .logic((context) => {
        paying.open();
        return untilAborted(context);
      });
    const servers = deployment();
    const old = await servers.start([pay]);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(paying.opened);
    await soon(old.app.stop());
    expect(await servers.log()).toEqual(['go']);
    await servers.start([pay]);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(['go', 'run.failed']);
    expect((await servers.events()).at(-1)?.payload).toMatchObject({
      error: { message: expect.stringContaining(".afterCrash('fail')") },
    });
  });
});

const Look = AgentNetworkEvent.of('look', S.Struct({}));
const Seen = AgentNetworkEvent.of('seen', S.Struct({ by: S.String }));

describe('an agent that goes on whatever its run in another conversation comes to', () => {
  /** It has somebody look, and tells what came of that, if anything did. */
  const crew = (by: string, look: Work, react: (failure: unknown) => void) => [
    Agent.of('chief')
      .listensTo([Go])
      .emits([Look, Word])
      .logic(async ({ run, emit }) => {
        try {
          const seen = await run(Look.make({}), { until: Seen, contextId: 'hill' });
          emit(Word.make({ text: `seen by ${seen.by}` }));
        } catch (failure) {
          react(failure);
        }
      }),
    Agent.of('scout')
      .listensTo([Look])
      .emits([Seen])
      .logic(async (context) => {
        await look(context as never);
        context.emit(Seen.make({ by }));
      }),
  ];

  it.each([
    ['returns', () => {}],
    [
      'throws an error of its own',
      () => {
        throw new Error('nobody has looked');
      },
    ],
  ])('is not done when it %s because of the handover', async (_, react) => {
    const failures: unknown[] = [];
    const looking = createDoor();
    const look: Work = (context) => {
      looking.open();
      return untilAborted(context);
    };
    const servers = deployment();
    const old = await servers.start(
      crew('old', look, (failure) => {
        failures.push(failure);
        react();
      }),
    );
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(looking.opened);
    await soon(old.app.stop());
    expect(failures).toHaveLength(1);
    expect(old.error).not.toHaveBeenCalled();
    await servers.start(crew('new', async () => {}, react));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual([
      ...['go', 'child.started', 'run.recovered', 'child.ended', 'word', 'run.completed'],
    ]);
    expect((await servers.events()).at(-2)?.payload).toEqual({ text: 'seen by new' });
  });
});

const Question = AgentNetworkEvent.of('question', S.Struct({ n: S.Number }));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ by: S.String }));

/** Somebody who asks, and somebody who takes a second to answer. */
const office = (by: string, heard: string[], think: () => Promise<void> = () => wait(SECOND)) => [
  Agent.of('boss')
    .listensTo([Go])
    .emits([Question, Word])
    .logic(async ({ ask, emit }) => {
      const reply = await ask(Question.make({ n: 1 }), Reply);
      heard.push(`${by} hears of ${reply.by}`);
      emit(Word.make({ text: reply.by }));
    }),
  Agent.of('clerk')
    .listensTo([Question])
    .emits([Reply])
    .logic(async ({ emit }) => {
      await think();
      emit(Reply.make({ by }));
    }),
];

describe('a question of an agent', () => {
  const answered = ['go', 'question', 'run.recovered', 'reply', 'word', 'run.completed'];

  it('is asked once, and answered in the next process', async () => {
    const heard: string[] = [];
    const servers = deployment();
    const thinking = createDoor();
    const think = (): Promise<void> => {
      thinking.open();
      return new Promise(() => {});
    };
    const old = await servers.start(office('old', heard, think));
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(thinking.opened);
    await soon(old.app.stop());
    await servers.start(office('new', heard));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(answered);
    expect(heard).toEqual(['new hears of new']);
  });

  it('is asked in the next process with the same words when it was on its way', async () => {
    const heard: string[] = [];
    const { servers, goOn, reached } = slowStore(({ name }) => name === 'question');
    const old = await servers.start(office('old', heard));
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    // Who asked it goes on to wait for its answer in the next process.
    expect(await servers.log()).toEqual(['go', 'question']);
    await servers.start(office('new', heard));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(answered);
    expect(heard).toEqual(['new hears of new']);
  });

  it('is answered by what the old process still has to store', async () => {
    const heard: string[] = [];
    const { servers, goOn, reached } = slowStore(({ name }) => name === 'reply');
    const old = await servers.start(office('old', heard, async () => {}));
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    await servers.start(office('new', heard));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual([
      ...['go', 'question', 'reply', 'run.recovered', 'word', 'run.completed'],
    ]);
    expect(heard).toEqual(['new hears of old']);
  });
});

describe('a run that is just about to begin', () => {
  it('begins, and goes on in the next process', async () => {
    const { servers, goOn, reached } = slowStore(({ name }) => name === 'go');
    const old = await servers.start(staff('old', untilAborted));
    const started = old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    const run = await started;
    await expect(run.outcome()).rejects.toMatchObject({ goesOnElsewhere: true });
    expect((await servers.log())[0]).toBe('go');
    await servers.start(staff('new'));
    await untilRunEnds(servers);
    const log = await servers.log();
    expect(log.filter((name) => !name.startsWith('run.'))).toEqual(['go', 'draft', 'done']);
    expect(log.at(-1)).toBe('run.completed');
  });

  it('counts as handed over when the store has not said by then whether it has it', async () => {
    const { servers, goOn, reached } = slowStore(({ name }) => name === 'go');
    const old = await servers.start(staff('old', untilAborted));
    const started = old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    await soon(old.app.stop());
    const run = await started;
    await expect(run.outcome()).rejects.toMatchObject({ goesOnElsewhere: true });
    expect(old.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('stopped before the store had answered'),
      { runIds: ['r'] },
    );
    goOn();
    await wait(SECOND);
    // Whoever comes next begins it, at once.
    await servers.start(staff('new'));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(['go', 'run.recovered', 'draft', 'done', 'run.completed']);
    expect(await servers.record('r')).toMatchObject({ crashes: 0 });
  });
});

describe('a message for a run that goes on', () => {
  it('that is on its way when the app stops is there for the next process', async () => {
    const heard: string[] = [];
    const listener = (by: string, isPatient: boolean) =>
      Agent.of('editor')
        .listensTo([Go, Word])
        .logic(async (context) => {
          const { triggerEvent, signal } = context;
          heard.push(`${by} hears ${triggerEvent.name}`);
          if (isPatient && Go.is(triggerEvent)) await untilAborted({ signal });
        });
    const { servers, goOn, reached } = slowStore(isWord);
    const old = await servers.start([listener('old', true), helper()]);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(heard).toEqual(['old hears go']));
    const starting = old.app.start(Word.make({ text: 'also' }), { contextId, whenBusy: 'steer' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    const run = await starting;
    expect(run.runId).toBe('r');
    await expect(run.outcome()).rejects.toMatchObject({ goesOnElsewhere: true });
    expect(await servers.log()).toEqual(['go', 'word']);
    await servers.start([listener('new', false), helper()]);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(['go', 'word', 'run.recovered', 'run.completed']);
    expect(heard).toEqual(['old hears go', 'new hears go', 'new hears word']);
  });

  it('holds up nobody when the store does not take it', async () => {
    const { servers, reached } = slowStore(isWord);
    const old = await servers.start([...staff('old', untilAborted), helper()]);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await untilLogged(servers, ['go', 'draft']);
    const starting = old.app.start(Word.make({ text: 'also' }), { contextId, whenBusy: 'steer' });
    await soon(reached);
    expect(await timeOf(() => old.app.stop())).toBeLessThanOrEqual(10 * SECOND);
    expect(old.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('stopped before the store had answered'),
      { runIds: ['r'] },
    );
    const refused = await soon(starting);
    expect(await refused.outcome()).toMatchObject({ payload: { reason: 'shutdown' } });
    await servers.start([...staff('new'), helper()]);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
  });

  it.each([
    ['before', false, ['old reads []']],
    ['after', true, ['new takes []', 'new reads []']],
  ])('that an agent has taken, and another process as well, fails nothing: the store says so %s the app stops', async (_, isLate, rest) => {
    const Words = ContextFold.of('words', { scope: 'run' })
      .initial((): readonly string[] => [])
      .on(Word, (words, { payload }) => [...words, payload.text]);
    const takes = createDoor();
    const did: string[] = [];
    const listener = (by: string) =>
      Agent.of('editor')
        .listensTo([Go, Word])
        .emits([Done])
        .folds([Words])
        .logic(async ({ triggerEvent, inbox, folds, emit }) => {
          if (!Go.is(triggerEvent)) return;
          await takes.opened;
          const taken = inbox.take([Word]).map(({ payload }) => payload.text);
          did.push(`${by} takes [${taken}]`);
          did.push(`${by} reads [${await folds.words()}]`);
          emit(Done.make({ by }));
        });
    let isSlow = false;
    const { servers, goOn, reached } = slowStore((event) => isSlow && isWord(event));
    const old = await servers.start([listener('old')]);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    const also = { ...{ contextId, idempotencyKey: 'k' }, whenBusy: 'steer' } as const;
    const starting = old.app.start(Word.make({ text: 'also' }), also);
    await wait(SECOND);
    const next = await servers.start([listener('new')]);
    const other = await soon(
      next.app.start(Word.make({ text: 'also' }), { ...also, whenBusy: 'parallel' }),
    );
    isSlow = true;
    takes.open();
    await soon(reached);
    if (!isLate) {
      goOn();
      await soon(starting);
    }
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    expect(await starting).toMatchObject({ runId: other.runId, duplicate: true });
    await untilRunEnds(servers);
    expect(did).toEqual(['old takes [also]', ...rest]);
    expect(await servers.record('r')).toMatchObject({ result: { status: 'completed' } });
    expect((await servers.log()).filter((name) => name === 'word')).toHaveLength(1);
    for (const { error, warn } of [old, next]) {
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    }
  });
});

describe('a run that is taken over by a process that stops', () => {
  /** A process that has just asked for the runs of one that is gone. */
  const claiming = async (work?: Work) => {
    const servers = deployment();
    const gone = await servers.start(staff('gone', untilAborted));
    await gone.app.start(Go.make({}), { contextId, runId: 'r' });
    await untilLogged(servers, ['go', 'draft']);
    await soon(gone.app.stop());
    const [asks, answers] = [createDoor(), createDoor()];
    const { runs } = servers.store;
    if (!runs) throw new Error('the in-memory store has a ledger');
    const slow = deployment({
      ...servers.store,
      runs: {
        ...runs,
        claim: async (options) => {
          const claimed = await runs.claim(options);
          if (claimed.length > 0) {
            asks.open();
            await answers.opened;
          }
          return claimed;
        },
      },
    });
    const old = await slow.start(staff('old', work));
    await soon(asks.opened);
    return { servers, old, answer: answers.open };
  };

  it('is given up at once, and carried on by the next one', async () => {
    const { servers, old, answer } = await claiming();
    const stopped = old.app.stop();
    await wait(SECOND);
    answer();
    await soon(stopped);
    expect(await servers.log()).toEqual(['go', 'draft']);
    expect(await servers.record('r')).toMatchObject({ epoch: 2, crashes: 0 });
    await servers.start(staff('new'));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
    expect((await servers.events()).at(-2)?.payload).toEqual({ by: 'new' });
    expect(await servers.record('r')).toMatchObject({ epoch: 3, crashes: 0 });
  });

  it('is brought to its end there when it has time to drain', async () => {
    const { servers, old, answer } = await claiming();
    const stopped = old.app.stop({ drain: '1 minute' });
    await wait(SECOND);
    answer();
    await soon(stopped);
    expect(await servers.log()).toEqual(wholeLog);
    expect((await servers.events()).at(-2)?.payload).toEqual({ by: 'old' });
  });
});
