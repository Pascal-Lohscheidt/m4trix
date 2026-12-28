import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  FetchEndpoint,
  registerSSEStream,
  S,
} from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
  });

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse()); // what clients get to see
    registerAgent(answerer).subscribe(mainChannel).publishTo(client);
    endsOn(Answer); // the answer ends the run, and with it the response
  },
);

const api = network.expose(registerSSEStream({ triggerEvents: [Question] }));

export const POST = FetchEndpoint.from(api).handler();
