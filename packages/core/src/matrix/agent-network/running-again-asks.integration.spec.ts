import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  SECOND,
  startWith,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { AskOptions } from './replies.js';
import type { ReplyTarget } from './run-control.js';
import { connectionTo } from './stores/connection.spec-helper.js';

/** An `ask` whose process dies finds its request, and the answer to it, in the one after that. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Question = AgentNetworkEvent.of('question', S.Struct({ n: S.Number }));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ n: S.Number, by: S.String }));
const Hint = AgentNetworkEvent.of('hint', S.Struct({ n: S.Number }), { transient: true });
const Heard = AgentNetworkEvent.of('heard', S.Struct({ what: S.String }));

type Step = (step: string) => Promise<void> | void;
/** Where a process stops for good, and what its agents did until then. */
const until = (...at: string[]) => {
  const did: string[] = [];
  const step: Step = (name) => {
    did.push(name);
    return at.includes(name) ? new Promise(() => {}) : undefined;
  };
  return { did, step };
};

/** Asks `questions` side by side, and says what it heard. */
const asker = (step: Step, questions = 1, options: AskOptions<typeof Reply> = {}) =>
  Agent.of('asker')
    .listensTo([Go])
    .emits([Question, Heard])
    .logic(async ({ ask, emit }) => {
      const asked = Array.from({ length: questions }, async (_, i) => {
        const n = i + 1;
        const answer = await ask(Question.make({ n }), Reply, options).catch(
          (error: Error) => error,
        );
        const what = answer instanceof Error ? answer.message : answer.by;
        await step(`heard ${n}`);
        emit(Heard.make({ what: `${n}: ${what}` }));
      });
      await Promise.all(asked);
    });
/** Answers side by side. */
const replier = (by: string, step: Step, { fails = false } = {}) =>
  Agent.of('replier')
    .listensTo([Question])
    .emits([Reply])
    .parallel(3)
    .logic(async ({ triggerEvent, emit }) => {
      const { n } = triggerEvent.payload;
      await step(`reply ${n}`);
      if (fails) throw new Error('no idea');
      emit(Reply.make({ n, by }));
    });

const heardIn = async (servers: Deployment): Promise<string[]> =>
  (await servers.events())
    .filter(({ name }) => name === 'heard')
    .map(({ payload }) => (payload as { what: string }).what);

/** Begins a run with the agents of `a`, kills that process when it has done `last`, and goes on with `b`. */
async function crashOnce(
  a: { readonly did: readonly string[]; readonly agents: Parameters<Deployment['start']>[0] },
  last: string,
  next: Parameters<Deployment['start']>[0],
) {
  const servers = deployment();
  const first = await servers.start(a.agents);
  await first.app.start(Go.make({}), { contextId, runId: 'r' });
  await waitUntil(() => expect(a.did).toContain(last));
  // All that goes on besides comes to its end.
  await wait(SECOND);
  first.kill();
  const second = await servers.start(next);
  await untilOver(servers, 'r');
  return { servers, second };
}

describe('an agent that asked when its process died', () => {
  it('waits for the answer to what it had asked', async () => {
    const [a, b] = [until('reply 1'), until()];
    const { servers } = await crashOnce(
      { did: a.did, agents: [asker(a.step), replier('a', a.step)] },
      'reply 1',
      [asker(b.step), replier('b', b.step)],
    );
    expect(b.did).toEqual(['reply 1', 'heard 1']);
    expect(await servers.log()).toEqual([
      ...['go', 'question', 'run.recovered', 'reply', 'heard', 'run.completed'],
    ]);
    expect(await heardIn(servers)).toEqual(['1: b']);
  });

  it('gets the answer that is stored, and nobody has to answer again', async () => {
    const [a, b] = [until('heard 1'), until()];
    const { servers } = await crashOnce(
      { did: a.did, agents: [asker(a.step), replier('a', a.step)] },
      'heard 1',
      [asker(b.step), replier('b', b.step)],
    );
    expect(b.did).toEqual(['heard 1']);
    expect(await heardIn(servers)).toEqual(['1: a']);
  });

  it('gets it also when the store needs longer to give it than the agent would wait', async () => {
    const servers = deployment();
    const [a, b] = [until('heard 1'), until()];
    const options = { timeout: '1 second' } as const;
    const first = await servers.start([asker(a.step, 1, options), replier('a', a.step)]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(a.did).toContain('heard 1'));
    await wait(SECOND);
    first.kill();
    const slow = connectionTo(servers.store, async (name, goOn) => {
      if (name === 'readRun') await new Promise((resolve) => setTimeout(resolve, 3 * SECOND));
      return goOn();
    });
    await startWith(slow, [asker(b.step, 1, options), replier('b', b.step)]);
    await untilOver(servers, 'r');
    expect(await heardIn(servers)).toEqual(['1: a']);
  });

  it('gets the first answer when there are more', async () => {
    const [a, b] = [until('heard 1'), until()];
    const second = Agent.of('second')
      .listensTo([Reply])
      .emits([Reply])
      .logic(async ({ triggerEvent, emit }) => {
        const { n, by } = triggerEvent.payload;
        if (by !== 'late') emit(Reply.make({ n, by: 'late' }));
      });
    const { servers } = await crashOnce(
      { did: a.did, agents: [asker(a.step), replier('a', a.step), second] },
      'heard 1',
      [asker(b.step), replier('b', b.step), second],
    );
    expect(await heardIn(servers)).toEqual(['1: a']);
    expect((await servers.log()).filter((name) => name === 'reply')).toHaveLength(2);
  });

  it('has each of its questions, of which some were answered', async () => {
    const [a, b] = [until('reply 2', 'heard 1', 'heard 3'), until()];
    const { servers } = await crashOnce(
      { did: a.did, agents: [asker(a.step, 3), replier('a', a.step)] },
      'heard 3',
      [asker(b.step, 3), replier('b', b.step)],
    );
    expect(b.did.filter((step) => step.startsWith('reply'))).toEqual(['reply 2']);
    expect((await heardIn(servers)).sort()).toEqual(['1: a', '2: b', '3: a']);
    expect((await servers.log()).filter((name) => name === 'question')).toHaveLength(3);
  });

  it('is told once more that the other one has failed, and that does not try again', async () => {
    const [a, b] = [until('heard 1'), until()];
    const { servers } = await crashOnce(
      { did: a.did, agents: [asker(a.step), replier('a', a.step, { fails: true })] },
      'heard 1',
      [asker(b.step), replier('b', b.step)],
    );
    expect(b.did).toEqual(['heard 1']);
    expect(await heardIn(servers)).toEqual(['1: Agent "replier" failed on "question": no idea']);
  });

  it('has all of its time to wait once more', async () => {
    const options = { timeout: '10 seconds' } as const;
    const [a, b] = [until('reply 1'), until('reply 1')];
    const { servers } = await crashOnce(
      { did: a.did, agents: [asker(a.step, 1, options), replier('a', a.step)] },
      'reply 1',
      [asker(b.step, 1, options)],
    );
    expect(await heardIn(servers)).toEqual(['1: No reply to "question" within 10 seconds']);
    const events = await servers.events();
    const [recovered = 0, heard = 0] = ['m4trix:run.recovered', 'heard'].map(
      (name) => events.find((event) => event.name === name)?.meta.ts,
    );
    expect(heard - recovered).toBeGreaterThanOrEqual(10 * SECOND);
  });

  it('finds the answer that its `where` picks', async () => {
    const [a, b] = [until('heard 1'), until()];
    // It answers of its own accord, so without the correlation.
    const agents = (step: Step) => [
      asker(step, 1, { where: ({ payload }) => payload.by === 'oracle' }),
      Agent.of('oracle')
        .listensTo([Go])
        .emits([Reply])
        .logic(async ({ emit }) => {
          await wait(50);
          emit(Reply.make({ n: 0, by: 'fool' }));
          emit(Reply.make({ n: 0, by: 'oracle' }));
        }),
    ];
    const { servers } = await crashOnce(
      { did: a.did, agents: agents(a.step) },
      'heard 1',
      agents(b.step),
    );
    expect(await heardIn(servers)).toEqual(['1: oracle']);
    expect((await servers.log()).filter((name) => name === 'reply')).toHaveLength(2);
  });

  it('is told of the failure of its `where` as before', async () => {
    const [a, b] = [until('heard 1'), until()];
    const agents = (step: Step) => [
      asker(step, 1, {
        where: () => {
          throw new Error('bad where');
        },
      }),
      replier('a', step),
    ];
    const { servers } = await crashOnce(
      { did: a.did, agents: agents(a.step) },
      'heard 1',
      agents(b.step),
    );
    expect(await heardIn(servers)).toEqual([expect.stringContaining('bad where')]);
  });

  it('asks again for an answer that is never stored', async () => {
    const [a, b] = [until('heard'), until()];
    const agents = (step: Step) => [
      Agent.of('asker')
        .listensTo([Go])
        .emits([Question, Heard])
        .logic(async ({ ask, emit }) => {
          const hint = await ask(Question.make({ n: 1 }), Hint);
          await step('heard');
          emit(Heard.make({ what: `hint ${hint.n}` }));
        }),
      Agent.of('hinter')
        .listensTo([Question])
        .emits([Hint])
        .logic(async ({ emit }) => {
          await step('hint');
          emit(Hint.make({ n: 7 }));
        }),
    ];
    const { servers } = await crashOnce(
      { did: a.did, agents: agents(a.step) },
      'heard',
      agents(b.step),
    );
    expect(b.did).toEqual(['hint', 'heard']);
    expect(await heardIn(servers)).toEqual(['hint 7']);
    expect((await servers.log()).filter((name) => name === 'question')).toHaveLength(2);
  });

  it('is told when nobody can read the stored answer any more', async () => {
    const a = until('heard 1');
    const Changed = AgentNetworkEvent.of('reply', S.Struct({ n: S.String, by: S.String }));
    const changed = Agent.of('asker')
      .listensTo([Go])
      .emits([Question, Heard])
      .logic(async ({ ask, emit }) => {
        const answer = await ask(Question.make({ n: 1 }), Changed).catch((error: Error) => error);
        emit(Heard.make({ what: answer instanceof Error ? answer.message : 'read' }));
      });
    const { servers } = await crashOnce(
      { did: a.did, agents: [asker(a.step), replier('a', a.step)] },
      'heard 1',
      [changed],
    );
    expect(await heardIn(servers)).toEqual([
      expect.stringMatching(/the stored answer "reply" .* does not decode .*\(at n\)/),
    ]);
  });

  it('gets an answer that came from outside before it asked again', async () => {
    const a = until('heard 1');
    const servers = deployment();
    const first = await servers.start([asker(a.step)]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await servers.log()).toContain('question'));
    first.kill();
    const question = (await servers.events()).find(({ name }) => name === 'question');
    const door = until();
    // It waits a while before it comes to its question.
    const slow = Agent.of('asker')
      .listensTo([Go])
      .emits([Question, Heard])
      .logic(async ({ ask, emit }) => {
        door.did.push('back');
        await wait(5 * SECOND);
        const { by } = await ask(Question.make({ n: 1 }), Reply);
        emit(Heard.make({ what: by }));
      });
    const { app } = await servers.start([slow]);
    await waitUntil(() => expect(door.did).toEqual(['back']));
    const to = question?.meta as ReplyTarget;
    expect(await soon(app.reply(to, Reply.make({ n: 1, by: 'user' })))).toBe(true);
    await untilOver(servers, 'r');
    expect(await heardIn(servers)).toEqual(['user']);
  });
});

describe('an agent that got no answer in time', () => {
  type Asks = { readonly what: 'agent' | 'tool'; readonly answer: typeof Reply | typeof Hint };
  /** Asks, says what came of it, and is at work on something else when the answer comes. */
  const impatient = (step: Step, { what, answer }: Asks) => {
    const options = { timeout: '1 second' } as const;
    const nobody = (error: Error): string => error.message;
    const lookUp = Tool.of({ name: 'look-up', description: 'Asks' })
      .input(S.Struct({ n: S.Number }))
      .output(S.String)
      .emits([Question])
      .define(async ({ input: { n }, ask }) =>
        ask(Question.make({ n }), answer, options).then(() => 'an answer', nobody),
      );
    return Agent.of('asker')
      .listensTo([Go])
      .emits([Question, Heard])
      .tools([lookUp])
      .logic(async ({ ask, emit, tools }) => {
        const heard =
          what === 'tool'
            ? await tools.get(lookUp).execute({ n: 1 }, { toolCallId: 'call' })
            : await ask(Question.make({ n: 1 }), answer, options).then(() => 'an answer', nobody);
        emit(Heard.make({ what: heard }));
        await step('heard');
        emit(Heard.make({ what: `still ${heard}` }));
      });
  };
  const slow = Agent.of('slow')
    .listensTo([Question])
    .emits([Reply, Hint])
    .logic(async ({ emit }) => {
      await wait(3 * SECOND);
      emit(Reply.make({ n: 1, by: 'late' }));
      emit(Hint.make({ n: 1 }));
    });

  it.each<Asks>([
    { what: 'agent', answer: Reply },
    { what: 'agent', answer: Hint },
    { what: 'tool', answer: Reply },
  ])('gets none after the crash either, although it has come by then ($what, $answer.name)', async (how) => {
    const servers = deployment();
    const [a, b] = [until('heard'), until()];
    const first = await servers.start([impatient(a.step, how), slow]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await servers.log()).toContain('reply'));
    await wait(SECOND);
    first.kill();
    const next = await servers.start([impatient(b.step, how), slow]);
    await untilOver(servers, 'r');
    const nobody = 'No reply to "question" within 1 second';
    expect(await heardIn(servers)).toEqual([nobody, `still ${nobody}`]);
    expect((await servers.log()).filter((name) => name === 'question')).toHaveLength(1);
    // At once: it does not wait for another second.
    const events = await servers.events();
    const recovered = events.find(({ name }) => name === 'm4trix:run.recovered')?.meta.ts ?? 0;
    expect((events[events.length - 2]?.meta.ts ?? 0) - recovered).toBeLessThan(SECOND / 2);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('waits again when nobody knows what it did after that', async () => {
    const servers = deployment();
    const how: Asks = { what: 'agent', answer: Reply };
    const isNote: DieAt = ({ name, args }) =>
      name === 'runs.note' && String(args[1]).includes('told') ? 'before' : undefined;
    const first = await servers.start([impatient(until().step, how), slow], { dieAt: isNote });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await first.dead();
    await servers.start([impatient(until().step, how), slow]);
    await untilOver(servers, 'r');
    const heard = await heardIn(servers);
    expect(heard).toHaveLength(2);
    expect(heard[1]).toBe(`still ${heard[0]}`);
  });
});

it('an ask in an ask goes on in both of them', async () => {
  const Deep = AgentNetworkEvent.of('deep', S.Struct({}));
  const Found = AgentNetworkEvent.of('found', S.Struct({ by: S.String }));
  const agents = (by: string, step: Step) => [
    asker(step),
    Agent.of('replier')
      .listensTo([Question])
      .emits([Deep, Reply])
      .logic(async ({ triggerEvent, ask, emit }) => {
        const found = await ask(Deep.make({}), Found);
        await step('found');
        emit(Reply.make({ n: triggerEvent.payload.n, by: `${by} with ${found.by}` }));
      }),
    Agent.of('digger')
      .listensTo([Deep])
      .emits([Found])
      .logic(async ({ emit }) => {
        await step('dig');
        emit(Found.make({ by }));
      }),
  ];
  for (const [last, what] of [
    ['dig', '1: b with b'],
    ['found', '1: b with a'],
    ['heard 1', '1: a with a'],
  ] as const) {
    const [a, b] = [until(last), until()];
    const { servers } = await crashOnce(
      { did: a.did, agents: agents('a', a.step) },
      last,
      agents('b', b.step),
    );
    expect(await heardIn(servers)).toEqual([what]);
    const log = await servers.log();
    expect(log.filter((name) => name !== 'run.recovered')).toEqual([
      ...['go', 'question', 'deep', 'found', 'reply', 'heard', 'run.completed'],
    ]);
  }
});
