import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { RunningNetwork } from './running-network.js';

/**
 * An agent handles the events of a run one at a time, if it has no `.parallel(n)`. One that is asked
 * something back by the agent it asked waits for itself.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Draft = AgentNetworkEvent.of('draft', S.Struct({}));
const Clarify = AgentNetworkEvent.of('clarify', S.Struct({}));
const Detail = AgentNetworkEvent.of('detail', S.Struct({}));
const Research = AgentNetworkEvent.of('research', S.Struct({}));
const Finding = AgentNetworkEvent.of('finding', S.Struct({}));
const Text = AgentNetworkEvent.of('text', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({}));
const MayI = AgentNetworkEvent.of('may-i', S.Struct({}));
const YouMay = AgentNetworkEvent.of('you-may', S.Struct({}));

const TEN_SECONDS = 10_000;
/** Lets the faked clock go on for a moment, in which `promise` has to settle. */
const soon = async <A>(promise: Promise<A>): Promise<A> => {
  await vi.advanceTimersByTimeAsync(100);
  return promise;
};
const ids = { runId: 'r', contextId: 'c' };

/** Asks for a draft, and knows what the others want to know. */
const lead = (parallel: number) =>
  Agent.of('lead')
    .listensTo([Go, Clarify])
    .emits([Draft, Detail, Done])
    .parallel(parallel)
    .logic(async ({ triggerEvent, ask, emit }) => {
      if (triggerEvent.name === 'clarify') return emit(Detail.make({}));
      await ask(Draft.make({}), Text);
      emit(Done.make({}));
    });

/** Asks the lead for more before it writes. */
const askingWriter = Agent.of('writer')
  .listensTo([Draft])
  .emits([Clarify, Text])
  .logic(async ({ ask, emit }) => {
    await ask(Clarify.make({}), Detail);
    emit(Text.make({}));
  });

/** Asks a researcher, who needs an answer of the lead in return. */
const delegatingWriter = [
  Agent.of('writer')
    .listensTo([Draft])
    .emits([Research, Text])
    .logic(async ({ ask, emit }) => {
      await ask(Research.make({}), Finding);
      emit(Text.make({}));
    }),
  Agent.of('researcher')
    .listensTo([Research, Detail])
    .emits([Clarify, Finding])
    .logic(async ({ triggerEvent, emit }) =>
      emit(triggerEvent.name === 'research' ? Clarify.make({}) : Finding.make({})),
    ),
];

/** Tells the lead something, which needs no answer, and takes a minute. */
const slowWriter = Agent.of('writer')
  .listensTo([Draft])
  .emits([Clarify, Text])
  .logic(async ({ emit }) => {
    emit(Clarify.make({}));
    await new Promise((resolve) => setTimeout(resolve, 6 * TEN_SECONDS));
    emit(Text.make({}));
  });

/** Asks a person whether a text may be written, and tells the lead of that. */
const politeWriter = Agent.of('writer')
  .listensTo([Draft])
  .emits([Clarify, MayI, Text])
  .logic(async ({ ask, emit }) => {
    emit(Clarify.make({}));
    await ask(MayI.make({}), YouMay, { where: () => true });
    emit(Text.make({}));
  });
/** Asks one as well, whatever the others do. */
const guard = Agent.of('guard')
  .listensTo([Draft])
  .emits([MayI])
  .logic(async ({ ask }) => {
    await ask(MayI.make({}), YouMay, { where: () => true });
  });

describe('an agent that is asked back while it waits for the answer', () => {
  let app: RunningNetwork | undefined;
  const warn = vi.fn();
  const start = async (agents: AnyAgent[]) => {
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        for (const agent of agents)
          registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      },
      { logger: { warn } },
    );
    app = await soon(network.start());
    // Goes on up to the point where everybody waits.
    return soon(app.start(Go.make({}), { ...ids, until: Done }));
  };
  beforeEach(() => {
    vi.useFakeTimers();
    warn.mockClear();
  });
  afterEach(async () => {
    try {
      if (app) await soon(app.stop());
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ['asked by the one it asked', [askingWriter.produce()], 'draft'],
    ['asked by one further down', delegatingWriter.map((agent) => agent.produce()), 'draft'],
  ])('is worth one warning after ten seconds: %s', async (_how, others, request) => {
    const run = await start([lead(1).produce(), ...others]);
    await vi.advanceTimersByTimeAsync(TEN_SECONDS - 200);
    expect(warn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(6 * TEN_SECONDS);
    expect(warn.mock.calls).toEqual([
      [
        `[m4trix] agent "lead" may be waiting for itself: it asked with "${request}", and "clarify", ` +
          'which came of that, has waited 10 seconds for it. With .parallel(1) it handles nothing ' +
          'else of the run until it has its answer: allow more, or let another agent handle "clarify"',
        { agentId: 'lead', event: 'clarify', runId: 'r' },
      ],
    ]);
    await soon(run.cancel());
  });

  test('goes on with room for another event', async () => {
    const run = await start([lead(2).produce(), askingWriter.produce()]);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await vi.advanceTimersByTimeAsync(3 * TEN_SECONDS);
    expect(warn).not.toHaveBeenCalled();
  });

  test('says nothing while somebody is at work: the event may as well not matter', async () => {
    const run = await start([lead(1).produce(), slowWriter.produce()]);
    await vi.advanceTimersByTimeAsync(7 * TEN_SECONDS);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect(warn).not.toHaveBeenCalled();
  });

  test('says nothing while a person is asked: the run goes on with the answer', async () => {
    const run = await start([lead(1).produce(), politeWriter.produce()]);
    await vi.advanceTimersByTimeAsync(3 * TEN_SECONDS);
    expect(warn).not.toHaveBeenCalled();

    expect(await soon((app as RunningNetwork).reply(ids, YouMay.make({})))).toBe(true);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
  });

  test('is told of once that answer has not helped', async () => {
    const run = await start([lead(1).produce(), askingWriter.produce(), guard.produce()]);
    await vi.advanceTimersByTimeAsync(3 * TEN_SECONDS);
    expect(warn).not.toHaveBeenCalled();

    await soon((app as RunningNetwork).reply(ids, YouMay.make({})));
    await vi.advanceTimersByTimeAsync(TEN_SECONDS);
    expect(warn).toHaveBeenCalledTimes(1);
    await soon(run.cancel());
  });
});
