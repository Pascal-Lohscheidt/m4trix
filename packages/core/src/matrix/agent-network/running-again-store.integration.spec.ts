import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, SECOND, untilOver, wait, waitUntil } from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * What an agent has asked or begun before a crash has its answer in the store. While that does not say
 * it, the agent waits: an error would look like one of whom it asked.
 */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Question = AgentNetworkEvent.of('question', S.Struct({}));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ by: S.String }));
const Heard = AgentNetworkEvent.of('heard', S.Struct({ by: S.String }));

describe('an agent that runs again while the store is down', () => {
  it.each(['ask', 'run'] as const)('waits until that has the answer (%s)', async (how) => {
    let failures = 0;
    const store = connectionTo(
      createInMemoryNetworkStore({ durable: true }),
      async (name, goOn) => {
        if (name === 'readRun' && failures > 0) {
          failures--;
          throw new Error('the store is down');
        }
        return goOn();
      },
    );
    const servers = deployment(store);
    const heard: string[] = [];
    const agents = (by: string, begin: () => void, isStuck: boolean) => [
      Agent.of('asker')
        .listensTo([Go])
        .emits([Question, Heard])
        .logic(async ({ ask, run, emit }) => {
          begin();
          const answer =
            how === 'ask'
              ? ask(Question.make({}), Reply)
              : run(Question.make({}), { until: Reply });
          const what = await answer.then(
            (reply) => reply.by,
            (error: Error) => error.message,
          );
          heard.push(what);
          if (isStuck) await new Promise(() => {});
          emit(Heard.make({ by: what }));
        }),
      Agent.of('replier')
        .listensTo([Question])
        .emits([Reply])
        .logic(async ({ emit }) => emit(Reply.make({ by }))),
    ];
    const first = await servers.start(agents('a', () => {}, true));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(heard).toEqual(['a']));
    await wait(SECOND);
    first.kill();
    const second = await servers.start(
      agents(
        'b',
        () => {
          failures = 5;
        },
        false,
      ),
    );
    await untilOver(servers, 'r');
    expect(failures).toBe(0);
    expect(heard).toEqual(['a', 'a']);
    expect((await servers.log()).at(-1)).toBe('run.completed');
    // Once, not each time.
    const said = second.error.mock.calls.filter(([text]) => String(text).includes('trying again'));
    expect(said).toHaveLength(1);
  });
});
