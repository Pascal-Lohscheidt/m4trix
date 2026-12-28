import { Agent, AgentNetwork, AgentNetworkEvent, type RunningNetwork, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const setup: Parameters<typeof AgentNetwork.setup>[0] = () => {};
declare const app: RunningNetwork;
declare const contextId: string;
declare const user: { id: string };

// #region read
const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ history, emit }) => {
    const run = await history.run(); // the events of this run so far
    const last = await history.latest(Answer); // the newest answer: { event, cursor }
    const { events } = await history.context({
      events: [Question, Answer],
      limit: 20,
    }); // the newest 20 of the conversation, the oldest of them first

    const texts = events.map((event) => `${event.name}: ${event.payload.text}`);
    emit(Answer.make({ text: `${run.length} ${last?.event.payload.text} ${texts.join()}` }));
  });
// #endregion read
export { assistant };

// #region pages
const history = app.history({ contextId });
const newest = await history.context({ limit: 50 });

// The 50 before those. Without a `cursor` there are none.
const older = newest.cursor && (await history.context({ limit: 50, before: newest.cursor }));

// Later: only what came in since. A page without events has no `head`: keep the one you had.
let head = newest.head;
const news = await history.context({ after: head });
head = news.head ?? head;
// #endregion pages
console.log(older, news);

// #region memory
import { createInMemoryNetworkStore } from '@m4trix/core';

export const network = AgentNetwork.setup(setup, {
  store: createInMemoryNetworkStore({ ttl: '2 hours', maxContexts: 5000 }),
});
// #endregion memory

// #region processes
const shared = createInMemoryNetworkStore({ durable: true });
const start = () => AgentNetwork.setup(setup, { store: shared, name: 'support' }).start();

const [one, other] = await Promise.all([start(), start()]);
const first = await one.start(Question.make({ text: 'Hi' }), { contextId: 'chat-1' });
const second = await other.start(Question.make({ text: 'And?' }), { contextId: 'chat-1' });
// The second one waits until the first one is over.
// #endregion processes
console.log(first, second);

// #region delete
import { principalNamespace } from '@m4trix/core';

await network.getStore().deleteContext?.({
  namespace: principalNamespace(user.id),
  contextId,
});
// #endregion delete

// #region stop-detached
import { type ChildStartedPayload, RunLifecycleEvent } from '@m4trix/core';

const begun = await app.history({ contextId, principal: user }).context({
  names: [RunLifecycleEvent.childStarted],
});
for (const { payload } of begun.events) {
  const { runId, detached } = payload as ChildStartedPayload;
  if (detached) await app.cancel(runId, { principal: user }); // `false` when it was over
}
// #endregion stop-detached
