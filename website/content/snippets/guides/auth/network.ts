import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  DependencyLayer,
  type Principal,
  S,
} from '@m4trix/core';

export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const DeployWanted = AgentNetworkEvent.of('deploy-wanted', S.Struct({}));
export const ApprovalRequested = AgentNetworkEvent.of(
  'approval-requested',
  S.Struct({ action: S.String }),
);
export const ApprovalGiven = AgentNetworkEvent.of(
  'approval-given',
  S.Struct({ approved: S.Boolean }),
);
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// #region tenant
export const Search = DependencyLayer.of({ name: 'Search' }).define<{
  query(tenant: string, text: string): Promise<string[]>;
}>();

const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .dependsOn(Search)
  .logic(async ({ triggerEvent, principal, layers, emit }) => {
    const documents = await layers.Search.query(tenantOf(principal), triggerEvent.payload.text);
    emit(Answer.make({ text: `${documents.length} documents` }));
  });

/** The claims are what your `auth` put there, so their types are `unknown`. */
function tenantOf(principal: Principal | undefined): string {
  if (typeof principal?.tenant !== 'string') throw new Error('Sign in first');
  return principal.tenant;
}
// #endregion tenant

const deployer = Agent.of('deployer')
  .listensTo([DeployWanted])
  .emits([ApprovalRequested, Answer])
  .logic(async ({ ask, emit }) => {
    const { approved } = await ask(ApprovalRequested.make({ action: 'deploy' }), ApprovalGiven);
    emit(Answer.make({ text: approved ? 'Deployed' : 'Not deployed' }));
  });

export const network = AgentNetwork.dependsOn(Search).setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([ApprovalRequested, Answer]).proxy(proxy.sse());
    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    registerAgent(deployer).subscribe(mainChannel).publishTo(client);
    endsOn(Answer);
  },
);
