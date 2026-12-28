import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

declare const answerWith: (messages: ReadonlyArray<{ role: string; content: string }>) => string;

// #region history
const Message = AgentNetworkEvent.of('message', S.Struct({ role: S.String, text: S.String }));

const assistant = Agent.of('assistant')
  .listensTo([Message])
  .emits([Message])
  .logic(async ({ triggerEvent, history, emit }) => {
    if (triggerEvent.payload.role !== 'user') return;
    // The newest 50 events of the conversation, oldest first, the user's message included.
    const { events } = await history.context({ limit: 50, names: ['message'] });
    const messages = events.filter(Message.is).map(({ payload }) => ({
      role: payload.role,
      content: payload.text,
    }));
    emit(Message.make({ role: 'assistant', text: answerWith(messages) }));
  });
// #endregion history

export const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(assistant).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Message, (event) => event.payload.role === 'assistant');
});
export { Message };
