import { Agent, AgentNetworkEvent, DependencyLayer, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const Message = AgentNetworkEvent.of(
  'message',
  S.Struct({ role: S.Literals(['user', 'assistant']), text: S.String }),
);
const Db = DependencyLayer.of({ name: 'Db' }).define<object>();
const answerer = Agent.of('answerer')
  .listensTo([Question, Message])
  .emits([Answer, Message])
  .dependsOn(Db)
  .logic(async ({ emit }) => emit(Answer.make({ text: 'Hi' })));

// #region setup
import { AgentNetwork } from '@m4trix/core';

export const network = AgentNetwork.dependsOn(Db).setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer, Message]).proxy(proxy.sse());

    registerAgent(answerer).subscribe(mainChannel).publishTo(client);

    endsOn(Answer);
    endsOn(Message, ({ payload }) => payload.role === 'assistant');
  },
  { maxDepth: 20 },
);
// #endregion setup

// #region validate
const { errors, warnings } = network.validate();
// #endregion validate
console.log(errors, warnings);
