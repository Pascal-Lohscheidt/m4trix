// #region events
import { AgentNetworkEvent, S } from '@m4trix/core';

export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
/** A piece of the answer, for the screen: a transient event is streamed, but never stored. */
export const Token = AgentNetworkEvent.of('token', S.Struct({ text: S.String }), {
  transient: true,
});
// #endregion events

/** Your model call: yields the answer in pieces. */
declare function ask(prompt: string, signal: AbortSignal): AsyncIterable<string>;

// #region agent
import { Agent, AgentNetwork } from '@m4trix/core';

const writer = Agent.of('writer')
  .listensTo([Question])
  .emits([Token, Answer])
  .logic(async ({ triggerEvent, emit, signal }) => {
    let text = '';
    for await (const piece of ask(triggerEvent.payload.text, signal)) {
      emit(Token.make({ text: piece }));
      text += piece;
    }
    emit(Answer.make({ text }));
  });

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Token, Answer]).proxy(proxy.sse());
    registerAgent(writer).subscribe(mainChannel).publishTo(client);
    endsOn(Answer);
  },
);
// #endregion agent

// #region route
import { FetchEndpoint, registerSSEStream } from '@m4trix/core';

const api = network.expose(registerSSEStream({ channel: 'client', triggerEvents: [Question] }));
const endpoint = FetchEndpoint.from(api);

export const POST = endpoint.handler();
export const GET = endpoint.handler(); // for EventSource, which cannot POST
export const DELETE = endpoint.cancelHandler(); // the stop button
// #endregion route
