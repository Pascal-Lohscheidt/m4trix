import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { untilAborted, untilRunEnds } from './handover.spec-helper.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, SECOND, wait, waitUntil } from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** What an agent was told right before its app stopped: the next process tells it the same. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Msg = AgentNetworkEvent.of('msg', S.Struct({ text: S.String }));
const Question = AgentNetworkEvent.of('question', S.Struct({}));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ by: S.String }));
const Said = AgentNetworkEvent.of('said', S.Struct({ what: S.String }));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A store that takes its time with what agents were told, until the test says so. */
function slowToNote() {
  const [door, reached] = [createDoor(), createDoor()];
  const store = createInMemoryNetworkStore({ durable: true });
  const slow = connectionTo(store, async (name, goOn, args) => {
    if (name === 'runs.note' && String(args[1]).includes('"told"')) {
      reached.open();
      await door.opened;
    }
    return goOn();
  });
  return { servers: deployment(slow), goOn: door.open, reached: reached.opened };
}
const saidIn = async (servers: ReturnType<typeof deployment>): Promise<unknown[]> =>
  (await servers.events())
    .filter(({ name }) => name === 'said')
    .map(({ payload }) => (payload as { what: string }).what);
const textsOf = (messages: ReadonlyArray<{ payload: { text: string } }>): string =>
  `[${messages.map(({ payload }) => payload.text)}]`;

describe('an agent that has looked into its inbox right before its app stops', () => {
  type Clerk = {
    readonly take: () => string;
    readonly say: (what: string) => void;
    readonly signal: AbortSignal;
  };
  /** The clerk works on the first message, and `sender` sends one more each second. */
  const agents = (work: (clerk: Clerk) => Promise<unknown>) => [
    Agent.of('sender')
      .listensTo([Go])
      .emits([Msg])
      .logic(async ({ emit }) => {
        for (const text of ['first', 'second', 'third']) {
          emit(Msg.make({ text }));
          await sleep(SECOND);
        }
      }),
    Agent.of('clerk')
      .listensTo([Msg])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, emit, signal }) => {
        if (triggerEvent.payload.text !== 'first') {
          emit(Said.make({ what: `later: ${triggerEvent.payload.text}` }));
          return;
        }
        await work({
          take: () => textsOf(inbox.take()),
          say: (what) => emit(Said.make({ what })),
          signal,
        });
      }),
  ];

  it('is told the same again, when it has said something of it', async () => {
    const { servers, goOn, reached } = slowToNote();
    const asked: string[] = [];
    const clerk = async ({ take, say, signal }: Clerk) => {
      // The second one is there by now, and the third one is not.
      await sleep(1_500);
      const taken = take();
      asked.push(taken);
      say(`took ${taken}`);
      await sleep(5 * SECOND);
      if (!signal.aborted) say(`then ${take()}`);
    };
    const old = await servers.start(agents(clerk));
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    // Nobody else has it, as what the agent was told is not stored yet.
    expect(await servers.record('r')).toMatchObject({ epoch: 1, claimable: false });
    goOn();
    await soon(stopped);
    expect(await saidIn(servers)).toEqual(['took [second]']);
    await servers.start(agents(clerk));
    await untilRunEnds(servers);
    expect(asked).toEqual(['[second]', '[second]']);
    expect(await saidIn(servers)).toEqual(['took [second]', 'then [third]']);
  });

  it('is told what is there by then, when nothing came of it', async () => {
    const servers = deployment();
    const asked: string[] = [];
    const clerk =
      (ms: number) =>
      async ({ take, say, signal }: Clerk) => {
        await sleep(ms);
        asked.push(take());
        if (ms < 3 * SECOND) return untilAborted({ signal });
        return say(`took ${asked.at(-1)}`);
      };
    const old = await servers.start(agents(clerk(1_500)));
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(asked).toHaveLength(1));
    await soon(old.app.stop());
    await servers.start(agents(clerk(5 * SECOND)));
    await untilRunEnds(servers);
    // No message is lost, and none is there twice.
    expect(asked).toEqual(['[second]', '[second,third]']);
    expect(await saidIn(servers)).toEqual(['took [second,third]']);
  });
});

describe('an agent whose question has just timed out when its app stops', () => {
  /** Gives up after ten seconds, and does something else then. */
  const asker = (isSlow: boolean, says: 'before' | 'after') =>
    Agent.of('asker')
      .listensTo([Go])
      .emits([Question, Said])
      .logic(async ({ ask, emit, signal }) => {
        const answer = await ask(Question.make({}), Reply, { timeout: '10 seconds' }).then(
          ({ by }) => by,
          () => 'nobody',
        );
        if (says === 'before') emit(Said.make({ what: answer }));
        if (isSlow) await untilAborted({ signal });
        if (says === 'after') emit(Said.make({ what: answer }));
      });
  const late = Agent.of('late')
    .listensTo([Question])
    .emits([Reply])
    .logic(async ({ emit }) => {
      await sleep(12 * SECOND);
      emit(Reply.make({ by: 'late' }));
    });

  it.each([
    ['it had said so', 'before'],
    ['it had not come to that', 'after'],
  ] as const)('is told so again at once, also when %s', async (_, says) => {
    const { servers, goOn, reached } = slowToNote();
    const old = await servers.start([asker(true, says), late]);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(reached);
    const stopped = old.app.stop();
    await wait(SECOND);
    goOn();
    await soon(stopped);
    await servers.start([asker(false, says), late]);
    const begunAt = Date.now();
    await untilRunEnds(servers);
    expect(await saidIn(servers)).toEqual(['nobody']);
    const events = await servers.events();
    expect(events.filter(({ name }) => name === 'question')).toHaveLength(1);
    // It does not wait for ten seconds once more.
    const saidAt = events.find(({ name }) => name === 'said')?.meta.ts ?? 0;
    expect(saidAt - begunAt).toBeLessThan(3 * SECOND);
  });
});
