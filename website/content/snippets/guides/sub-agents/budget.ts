import { Agent, AgentNetwork } from '@m4trix/core';
import { Answer, Findings, Question, Research, researcher } from './child';

// #region catch
import { RunEndedError, RunLimitExceededError } from '@m4trix/core';

export const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Research, Answer])
  .logic(async ({ triggerEvent, run, emit }) => {
    const task = triggerEvent.payload.text;
    try {
      const { summary } = await run(Research.make({ task }), {
        until: Findings,
        maxTokens: 20_000,
      });
      emit(Answer.make({ text: `In short: ${summary}` }));
    } catch (error) {
      const isTooMuch =
        error instanceof RunEndedError && error.cause instanceof RunLimitExceededError;
      if (!isTooMuch) throw error;
      emit(Answer.make({ text: 'That needs more reading than I may do.' }));
    }
  });
// #endregion catch

export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());
    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    registerAgent(researcher).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(Answer);
  },
);
