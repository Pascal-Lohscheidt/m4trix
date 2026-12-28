import { AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const network = AgentNetwork.setup(() => {});

// #region scoped
import { Effect } from 'effect';

const program = Effect.scoped(
  Effect.gen(function* () {
    const app = yield* network.startScoped();
    return yield* Effect.promise(() => app.run(Question.make({ text: 'Hi' }), { until: Answer }));
  }),
);
// #endregion scoped
export { program };
