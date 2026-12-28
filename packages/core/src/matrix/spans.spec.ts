import { Effect, Schema as S, Tracer } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from './agent.js';
import { AgentNetwork } from './agent-network/agent-network.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) =>
    emit(Answer.make({ text: triggerEvent.payload.text.toUpperCase() })),
  );

const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Answer);
});

describe('the spans of a run', () => {
  afterEach(() => vi.restoreAllMocks());

  test('are not made when nobody gets them', async () => {
    const made = vi.spyOn(Tracer.nativeTracer, 'span');
    const app = await network.start();

    expect(await app.run(Question.make({ text: 'hi' }), { until: Answer })).toEqual({ text: 'HI' });

    await app.stop();
    expect(made).not.toHaveBeenCalled();
  });

  test('go to the tracer that the network is started with', async () => {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const app = yield* network.startScoped();
        yield* Effect.promise(() => app.run(Question.make({ text: 'hi' }), { until: Answer }));
      }).pipe(Effect.scoped, Effect.withTracer(tracer)),
    );

    const of = (name: string) => spans.filter((span) => span.name === name);
    const [listen] = of('agent.listen');
    const [invoke] = of('agent.invoke');
    const heard = {
      agentId: listen?.attributes.get('agentId'),
      'event.name': 'question',
      'event.payload': '{"text":"hi"}',
    };
    expect(Object.fromEntries(listen?.attributes ?? [])).toEqual({ ...heard, channel: 'main' });
    expect(Object.fromEntries(invoke?.attributes ?? [])).toEqual(heard);
    expect(invoke?.parent).toMatchObject({ _tag: 'Some', value: { spanId: listen?.spanId } });
    expect(of('event.publish').map((span) => span.attributes.get('event.name'))).toEqual(
      expect.arrayContaining(['question', 'answer']),
    );
  });
});
