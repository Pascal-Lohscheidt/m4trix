// #region events
import { AgentNetworkEvent, S } from '@m4trix/core';

export const DeployWanted = AgentNetworkEvent.of('deploy-wanted', S.Struct({ service: S.String }));

/** The question. It has all that will run: show it to the person. */
export const DeployAsked = AgentNetworkEvent.of(
  'deploy-asked',
  S.Struct({ id: S.String, service: S.String }),
);
export const DeployDecided = AgentNetworkEvent.of(
  'deploy-decided',
  S.Struct({ id: S.String, approved: S.Boolean }),
);
export const DeployDone = AgentNetworkEvent.of('deploy-done', S.Struct({ text: S.String }));
// #endregion events

// #region fold
import { ContextFold } from '@m4trix/core';

/** `decidedBy` is the id of the first event that decided it. */
type Question = { id: string; service: string; decidedBy?: string };

export const Questions = ContextFold.of('questions')
  .initial((): ReadonlyArray<Question> => [])
  .on(DeployAsked, (questions, { payload }) => [...questions, payload])
  .on(DeployDecided, (questions, { payload, meta }) =>
    questions.map((question) => {
      const isDecidedNow = question.id === payload.id && question.decidedBy === undefined;
      return isDecidedNow ? { ...question, decidedBy: meta.eventId } : question;
    }),
  );
// #endregion fold

type Call = { idempotencyKey: string; signal: AbortSignal };

async function deploy(service: string, _call: Call): Promise<void> {
  console.log(`deploying ${service}`);
}

// #region agents
import { Agent } from '@m4trix/core';

/** Run 1: asks. That ends the run, and nothing waits in memory. */
const planner = Agent.of('planner')
  .listensTo([DeployWanted])
  .emits([DeployAsked])
  .logic(async ({ triggerEvent, emit }) => {
    const { service } = triggerEvent.payload;
    emit(DeployAsked.make({ id: crypto.randomUUID(), service }));
  });

/** Run 2, a minute or a month later: the decision starts it, in the same conversation. */
const deployer = Agent.of('deployer')
  .listensTo([DeployDecided])
  .emits([DeployDone])
  .folds([Questions])
  .logic(async ({ triggerEvent, folds, once, emit }) => {
    const { payload, meta } = triggerEvent;
    const question = (await folds.questions()).find(({ id }) => id === payload.id);

    if (!question || question.decidedBy !== meta.eventId) {
      emit(DeployDone.make({ text: 'There is nothing to decide.' }));
    } else if (!payload.approved) {
      emit(DeployDone.make({ text: `${question.service} is not deployed.` }));
    } else {
      await once('deploy', (call) => deploy(question.service, call));
      emit(DeployDone.make({ text: `${question.service} is deployed.` }));
    }
  });
// #endregion agents

// #region network
import { AgentNetwork, createInMemoryNetworkStore } from '@m4trix/core';

const store = createInMemoryNetworkStore(); // in production one that lasts

export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([DeployAsked, DeployDone]).proxy(proxy.sse());
    registerAgent(planner).subscribe(mainChannel).publishTo(client);
    registerAgent(deployer).subscribe(mainChannel).publishTo(client);
    endsOn(DeployAsked);
    endsOn(DeployDone);
  },
  { store, name: 'deploys' },
);
// #endregion network
