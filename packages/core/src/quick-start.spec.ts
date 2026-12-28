import { expect, expectTypeOf, test } from 'vitest';
import { Agent, AgentNetwork, AgentNetworkEvent, S } from './index.js';

// The first example readers copy, as it is written in the docs. `process-exit.spec.ts` runs the
// same text as a script.
test('defines two events, an agent and a network, and gets an answer', async () => {
  const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
  const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

  const answerer = Agent.of('answerer')
    .listensTo([Question])
    .emits([Answer])
    .logic(async ({ triggerEvent, emit }) => {
      emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
    });

  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
  });

  const app = await network.start();
  const { text } = await app.run(Question.make({ text: 'Hi' }), { until: Answer });
  await app.stop();

  expect(text).toBe('You asked: Hi');
  expectTypeOf(text).toEqualTypeOf<string>();
});
