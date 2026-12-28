import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

declare function deploy(action: string): Promise<void>;

// #region events
const DeployWanted = AgentNetworkEvent.of('deploy-wanted', S.Struct({ service: S.String }));
const ApprovalRequested = AgentNetworkEvent.of(
  'approval-requested',
  S.Struct({ id: S.String, service: S.String }),
);
const ApprovalGiven = AgentNetworkEvent.of(
  'approval-given',
  S.Struct({ id: S.String, approved: S.Boolean }),
);
const Done = AgentNetworkEvent.of('done', S.Struct({ text: S.String }));
// #endregion events

// #region agents
/** Run 1: asks, and that ends the run. The request is kept in the conversation's history. */
const planner = Agent.of('planner')
  .listensTo([DeployWanted])
  .emits([ApprovalRequested])
  .logic(async ({ triggerEvent, emit }) => {
    emit(
      ApprovalRequested.make({
        id: crypto.randomUUID(),
        service: triggerEvent.payload.service,
      }),
    );
  });

/** Run 2, minutes or days later: the answer starts it, in the same conversation. */
const executor = Agent.of('executor')
  .listensTo([ApprovalGiven])
  .emits([Done])
  .logic(async ({ triggerEvent, history, emit }) => {
    const { id, approved } = triggerEvent.payload;
    const { events } = await history.context({
      names: [ApprovalRequested.name, ApprovalGiven.name],
    });
    const request = events.filter(ApprovalRequested.is).find((event) => event.payload.id === id);
    const answer = events.filter(ApprovalGiven.is).find((event) => event.payload.id === id);

    // The history holds this run's answer too. Only the first answer counts: it may come twice.
    const isFirst = answer?.meta.eventId === triggerEvent.meta.eventId;
    if (!request || !approved || !isFirst) {
      emit(Done.make({ text: 'Nothing to do.' }));
      return;
    }
    await deploy(request.payload.service);
    emit(Done.make({ text: `${request.payload.service} deployed.` }));
  });
// #endregion agents

// #region wiring
import { registerSSEStream } from '@m4trix/core';

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([ApprovalRequested, Done]).proxy(proxy.sse());
    registerAgent(planner).subscribe(mainChannel).publishTo(client);
    registerAgent(executor).subscribe(mainChannel).publishTo(client);
    endsOn(ApprovalRequested);
    endsOn(Done);
  },
);

// Both events start a run: `{ "name": "approval-given", "payload": { … } }`.
export const api = network.expose(
  registerSSEStream({ channel: 'client', triggerEvents: [DeployWanted, ApprovalGiven] }),
);
// #endregion wiring
