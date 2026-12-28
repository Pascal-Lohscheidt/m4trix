// #region events
import { Agent, AgentNetwork, AgentNetworkEvent, ChildRunEnded, S } from '@m4trix/core';

export const Release = AgentNetworkEvent.of('release', S.Struct({ version: S.String }));
export const Notes = AgentNetworkEvent.of('notes', S.Struct({ text: S.String }));
export const Released = AgentNetworkEvent.of('released', S.Struct({ image: S.String }));

// The job in the background, and what it ends with.
export const Build = AgentNetworkEvent.of('build', S.Struct({ version: S.String }));
export const Built = AgentNetworkEvent.of('built', S.Struct({ image: S.String }));
// #endregion events

const aWhile = () => new Promise((resolve) => setTimeout(resolve, 50));

// #region agents
export const manager = Agent.of('manager')
  .listensTo([Release])
  .emits([Build, Notes])
  .logic(async ({ triggerEvent, start, emit }) => {
    const { version } = triggerEvent.payload;
    await start(Build.make({ version }), { until: Built }); // begun, not done
    emit(Notes.make({ text: `What is new in ${version}` }));
  });

export const builder = Agent.of('builder')
  .listensTo([Build])
  .emits([Built])
  .logic(async ({ triggerEvent, emit }) => {
    await aWhile();
    emit(Built.make({ image: `shop:${triggerEvent.payload.version}` }));
  });

export const shipper = Agent.of('shipper')
  .listensTo([ChildRunEnded])
  .emits([Released])
  .logic(async ({ triggerEvent, emit }) => {
    const { status, error, result } = triggerEvent.payload;
    if (!result) throw new Error(`The build ${status}: ${error?.message ?? 'no image'}`);
    emit(Released.make({ image: Built.decode(result).payload.image }));
  });
// #endregion agents

// #region wiring
export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Notes, Released]).proxy(proxy.sse());

    registerAgent(manager).subscribe(mainChannel).publishTo(client);
    registerAgent(builder).subscribe(mainChannel).publishTo(mainChannel);
    registerAgent(shipper).subscribe(mainChannel).publishTo(client);

    endsOn(Released);
  },
);
// #endregion wiring

// #region scenario
export const scenario = {
  start: Release.make({ version: '2.1' }),
};
// #endregion scenario
