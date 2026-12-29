import { Schema as S } from 'effect';
import { afterAll, describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent, type EventMeta } from './agent-network-event.js';
import { letTimePass } from './fake-clock.spec-helper.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { AskTimeoutError } from './replies.js';
import { isRunEndEnvelope } from './run-lifecycle.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { contextId, key, shareStore, startTalk, useTalks } from './talks.spec-helper.js';

/**
 * Two processes with one store, in which agents ask one question after the other, and give some of
 * them up. Several people answer each of them, in either process, at once or late, also twice. Some
 * runs are cancelled. The store is slow, fails before or after it has done what it was asked, and a
 * process sleeps for longer than its lease: the other one ends its runs then, or carries them on.
 * Whatever happens:
 *
 * - a question has one answer at most, and its agent gets the one that the log has;
 * - who is told `false` has not given it, nor will have, and who is told `true` has: unless the run was
 *   cancelled or given up in that moment, and the question has no answer then;
 * - a question that is still open can be answered from either process;
 * - every run has one end, with nothing after it, and no process has a timer left.
 */

const LEASE = 1_000;
const COMPLETED = 'm4trix:run.completed';
const Quiz = AgentNetworkEvent.of('quiz', S.Struct({ questions: S.Number }));
const Question = AgentNetworkEvent.of('question', S.Struct({ n: S.Number }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ by: S.String }));
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

/** What came of all of it, in all schedules. */
const seen = {
  ...{ answered: 0, refused: 0, unknown: 0, givenUp: 0 },
  ...{ cancelled: 0, lost: 0, recovered: 0 },
};

useTalks();

/** One of the processes, and what lies between it and the store. */
async function startProcess(
  shared: ReturnType<typeof shareStore>,
  random: Random,
  {
    failures,
    recovery,
    onQuestion,
  }: { failures: number; recovery: boolean; onQuestion: (meta: EventMeta) => void },
) {
  let failing = failures;
  let awake: Promise<void> | undefined;
  let wakeUp = (): void => {};
  const store = connectionTo(shared.inner, async (_, goOn) => {
    const [isLost, isAnswerLost] = [random.chance(failing), random.chance(failing)];
    await sleep(random.upTo(20));
    await awake;
    if (isLost) throw new Error('the store is down');
    const answer = await goOn();
    await awake;
    if (isAnswerLost) throw new Error('the answer got lost');
    return answer;
  });
  /** What the agents were told, by the question. */
  const got = new Map<string, string>();
  const quizmaster = Agent.of('quizmaster')
    .listensTo([Quiz])
    .emits([Question])
    .logic(async ({ triggerEvent, ask }) => {
      for (let n = 1; n <= triggerEvent.payload.questions; n++) {
        const patience = random.chance(0.3) ? { timeout: 100 + random.upTo(1_500) } : undefined;
        try {
          const { payload, meta } = await ask(Question.make({ n }), [Answer], patience);
          got.set(meta.causationId as string, payload.by);
        } catch (error) {
          if (!(error instanceof AskTimeoutError)) throw error;
          seen.givenUp += 1;
        }
      }
    });
  const { app, network } = await startTalk(
    { store },
    {
      agents: [quizmaster],
      hasSpeaker: false,
      setup: { lease: LEASE },
      start: { recovery: recovery && {} },
    },
  );
  const listenOn = async (): Promise<void> => {
    try {
      for await (const { meta } of app.events({ contextId }, { events: [Question] })) {
        onQuestion(meta);
      }
    } catch {
      // The store has failed several times in a row.
      await listenOn();
    }
  };
  void listenOn();
  return {
    app,
    network,
    got,
    nap: async (millis: number): Promise<void> => {
      awake = new Promise((resolve) => {
        wakeUp = resolve;
      });
      await sleep(millis);
      awake = undefined;
      wakeUp();
    },
    calmDown: (): void => {
      failing = 0;
    },
  };
}
type Process = Awaited<ReturnType<typeof startProcess>>;

const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);

describe('questions of two processes with one store', () => {
  afterAll(() => {
    // Else it was too easy.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(0);
  });

  test.each(SEEDS)('have one answer each (seed %i)', { timeout: 30_000 }, async (seed) => {
    const random = randomFrom(seed);
    const failures = seed % 3 === 0 ? 0.05 : 0;
    const shared = shareStore();
    const logged = async () => (await shared.inner.readContext(key)).events;
    /** What somebody was told who has given an answer. */
    const told: Array<{
      readonly by: string;
      readonly question: EventMeta;
      readonly isTaken: unknown;
    }> = [];
    const answer = async ({ app }: Process, question: EventMeta): Promise<unknown> => {
      const by = `person ${told.length} ${random.upTo(1e9)}`;
      const isTaken = await app
        .reply(question, Answer.make({ by }))
        .catch((error: unknown) => error);
      told.push({ by, question, isTaken });
      return isTaken;
    };

    const busy: Array<Promise<unknown>> = [];
    const heard = new Set<string>();
    const onQuestion = (question: EventMeta): void => {
      if (heard.has(question.eventId as string)) return;
      heard.add(question.eventId as string);
      for (let people = random.upTo(3); people > 0; people--) {
        const person = async () => {
          await sleep(random.upTo(1_500));
          const process = random.oneOf(both);
          await answer(process, question);
          if (random.chance(0.3)) await answer(random.oneOf(both), question);
        };
        busy.push(person());
      }
    };
    const options = { failures, onQuestion, recovery: seed % 2 === 0 };
    const here = await startProcess(shared, random, options);
    const there = await startProcess(shared, random, options);
    const both = [here, there] as const;

    const quizzes = Array.from({ length: 8 }, async (_, i) => {
      await sleep(random.upTo(3_000));
      const quiz = Quiz.make({ questions: 1 + random.upTo(3) });
      const how = { contextId, runId: `run-${i}`, whenBusy: 'parallel' } as const;
      // It may be there although the store has said that it is not.
      await random
        .oneOf(both)
        .app.start(quiz, how)
        .catch(() => {});
      if (random.chance(0.8)) return;
      await sleep(random.upTo(1_500));
      await random
        .oneOf(both)
        .app.cancel(how.runId)
        .catch(() => {});
    });
    const naps = both.map(async ({ nap }) => {
      await sleep(random.upTo(4_000));
      await nap(random.oneOf([LEASE / 2, 2 * LEASE, 4 * LEASE]));
    });
    await letTimePass(Promise.all([...quizzes, ...naps]), 5);
    while (busy.length > 0) await letTimePass(Promise.all(busy.splice(0)), 5);
    for (const { calmDown } of both) calmDown();

    // Whatever was sent and lost, each question can still be answered, until all of them are.
    const openOnes = async (): Promise<readonly EventMeta[]> => {
      const log = await logged();
      const over = new Set(log.filter(isRunEndEnvelope).map(({ meta }) => meta.runId));
      const answered = new Set(log.map(({ name, meta }) => name === 'answer' && meta.causationId));
      return log
        .filter(({ name, meta }) => name === 'question' && !over.has(meta.runId))
        .filter(({ meta }) => !answered.has(meta.eventId))
        .map(({ meta }) => meta);
    };
    /** One that is carried on may have to wait for its turn, and no process knows it then. */
    const isOver = async (): Promise<boolean> => {
      const log = await logged();
      const ended = new Set(log.filter(isRunEndEnvelope).map(({ meta }) => meta.runId));
      return (
        log.every(({ meta }) => ended.has(meta.runId)) &&
        both.every(({ network }) => [...network.getRunRegistry().all()].length < 1)
      );
    };
    while (!(await isOver())) {
      for (const question of await openOnes()) {
        const isTaken = await letTimePass(answer(random.oneOf(both), question), 5);
        expect(isTaken).toEqual(expect.any(Boolean));
      }
      await letTimePass(sleep(LEASE), 5);
    }
    await letTimePass(sleep(10 * LEASE), 20);

    const log = await logged();
    for (const runId of new Set(log.map(({ meta }) => meta.runId))) {
      const own = log.filter(({ meta }) => meta.runId === runId);
      expect(own.map(isRunEndEnvelope).indexOf(true), `the end of ${runId}`).toBe(own.length - 1);
    }
    const answers = log.filter(({ name }) => name === 'answer');
    const questions = answers.map(({ meta }) => meta.causationId);
    expect(new Set(questions).size).toBe(questions.length);
    const byOf = ({ payload }: { readonly payload: unknown }) => (payload as { by: string }).by;
    const given = answers.map(byOf);
    const endOf = ({ runId }: Pick<EventMeta, 'runId'>) =>
      log.filter(({ meta }) => meta.runId === runId).at(-1) as (typeof log)[number];
    for (const { by, isTaken, question } of told) {
      const isGiven = given.includes(by);
      const { name, payload } = endOf(question);
      if (isTaken === true && !isGiven) {
        expect(name, `the end of the run that has not stored what ${by} said`).not.toBe(COMPLETED);
        expect(questions).not.toContain(question.eventId);
      }
      // A store that says no, and has it: the run fails then.
      const { kind } = (payload as { error?: { kind?: string } }).error ?? {};
      if (isTaken === false && kind !== 'store-error') expect(isGiven, by).toBe(false);
    }
    for (const [question, by] of [...here.got, ...there.got]) {
      const stored = answers.find(({ meta }) => meta.causationId === question);
      expect(stored && byOf(stored), `the answer to ${question}`).toBe(by);
    }

    const times = (event: string) => log.filter(({ name }) => name === event).length;
    seen.answered += answers.length;
    seen.refused += told.filter(({ isTaken }) => isTaken === false).length;
    seen.unknown += told.filter(({ isTaken }) => isTaken instanceof Error).length;
    seen.cancelled += times('m4trix:run.cancelled');
    seen.lost += times('m4trix:run.failed');
    seen.recovered += times('m4trix:run.recovered');
  });
});
