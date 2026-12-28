import { Agent, AgentNetworkEvent, S } from '@m4trix/core';

const Topic = AgentNetworkEvent.of('topic', S.Struct({ text: S.String }));
const Outline = AgentNetworkEvent.of('outline', S.Struct({ points: S.Array(S.String) }));
const Draft = AgentNetworkEvent.of('draft', S.Struct({ text: S.String }));
const Progress = AgentNetworkEvent.of('progress', S.Struct({ point: S.String }), {
  transient: true,
});

const planner = Agent.of('planner')
  .listensTo([Topic])
  .emits([Outline])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Outline.make({ points: [`What is ${triggerEvent.payload.text}?`, 'Why now?'] }));
  });

const writer = Agent.of('writer')
  .listensTo([Outline])
  .emits([Progress, Draft])
  .logic(async ({ triggerEvent, emit }) => {
    for (const point of triggerEvent.payload.points) emit(Progress.make({ point }));
    emit(Draft.make({ text: triggerEvent.payload.points.join('\n') }));
  });

// #region setup
import { AgentNetwork } from '@m4trix/core';

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const plans = createChannel('plans');
    const client = createChannel('client').proxy(proxy.sse());

    registerAgent(planner).subscribe(mainChannel).publishTo(plans);
    registerAgent(writer).subscribe(plans).publishTo(client);

    endsOn(Draft);
  },
);
// #endregion setup

// #region start
const app = await network.start();
// #endregion start

// #region run
const draft = await app.run(Topic.make({ text: 'typed events' }), { until: Draft });
console.log(draft.text);
// #endregion run

// #region follow
const run = await app.start(Topic.make({ text: 'typed events' }), { contextId: 'article-7' });

for await (const event of run.events([Progress, Draft])) {
  if (event.name === 'progress') console.log('…', event.payload.point);
  else console.log(event.payload.text);
}

const outcome = await run.outcome();
console.log(outcome.status); // 'completed', 'failed' or 'cancelled'
// #endregion follow

// #region queue
const chat = { contextId: 'article-8' };
const first = await app.start(Topic.make({ text: 'typed events' }), chat);
const second = await app.start(Topic.make({ text: 'typed runs' }), chat); // waits for the first

const urgent = await app.start(Topic.make({ text: 'only the title' }), {
  ...chat,
  whenBusy: 'interrupt', // stops the first, and the second never begins
});
// #endregion queue
console.log(first.runId, second.runId, urgent.runId);

// #region history
const { events } = await app.history({ contextId: 'article-7' }).context({ limit: 50 });
console.log(events.map((event) => event.name)); // Progress is transient: not stored
// #endregion history

// #region stop
await app.stop({ drain: '30 seconds' });
// #endregion stop
