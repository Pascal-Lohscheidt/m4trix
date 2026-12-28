import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

// #region events
export const UserMessage = AgentNetworkEvent.of('user-message', S.Struct({ text: S.String }));
export const Task = AgentNetworkEvent.of('task', S.Struct({ query: S.String }));
export const TaskResult = AgentNetworkEvent.of('task-result', S.Struct({ rows: S.Number }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
// #endregion events

// #region agents
export const coordinator = Agent.of('coordinator')
  .listensTo([UserMessage])
  .emits([Task, Answer])
  .logic(async ({ triggerEvent, ask, emit }) => {
    // Publishes the task, then waits for the result that answers it.
    const { rows } = await ask(Task.make({ query: triggerEvent.payload.text }), TaskResult, {
      timeout: '30 seconds',
    });
    emit(Answer.make({ text: `Found ${rows} rows` }));
  });

export const worker = Agent.of('worker')
  .listensTo([Task])
  // A reply: nothing listens to it, the waiting coordinator receives it.
  .emits([TaskResult], { reply: true })
  .logic(async ({ emit }) => {
    emit(TaskResult.make({ rows: 42 }));
  });
// #endregion agents

// #region wiring
export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const work = createChannel('work').events([Task, TaskResult]);
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());

    registerAgent(coordinator).subscribe(mainChannel).publishTo(work).publishTo(client);
    registerAgent(worker).subscribe(work).publishTo(work);

    endsOn(Answer);
  },
);
// #endregion wiring

// #region scenario
export const scenario = {
  start: UserMessage.make({ text: 'orders from last week' }),
};
// #endregion scenario
