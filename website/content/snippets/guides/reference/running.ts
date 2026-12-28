import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  ContextFold,
  DependencyLayer,
  type EventMeta,
  type Principal,
  S,
} from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Token = AgentNetworkEvent.of('token', S.Struct({ text: S.String }), { transient: true });
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const Refused = AgentNetworkEvent.of('refused', S.Struct({ why: S.String }));
const Approved = AgentNetworkEvent.of('approved', S.Struct({ by: S.String }));
const Conversation = ContextFold.of('conversation')
  .initial((): ReadonlyArray<string> => [])
  .on(Question, (turns, { payload }) => [...turns, payload.text]);
interface Database {
  find(text: string): Promise<string>;
}
const Db = DependencyLayer.of({ name: 'Db' }).define<Database>();
declare const database: Database;
const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Token, Answer, Refused])
  .dependsOn(Db)
  .logic(async ({ emit }) => emit(Answer.make({ text: 'Hi' })));
const network = AgentNetwork.dependsOn(Db).setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Answer);
});
declare const request: { meta: EventMeta };
declare const principal: Principal;
declare const contextId: string;
declare const webhook: { id: string };
declare const wireChat: Parameters<typeof AgentNetwork.setup>[0];

// #region start
export const app = await network.start({
  layers: { Db: Db.make(database) },
  maxDuration: '2 minutes',
});
// #endregion start

// #region run
const { text } = await app.run(Question.make({ text: 'Hi' }), { until: Answer });

const first = await app.run(Question.make({ text: 'Hi' }), { until: [Answer, Refused] });
console.log(text, first.name === 'answer' ? first.payload.text : first.payload.why);
// #endregion run

// #region follow
const run = await app.start(Question.make({ text: 'Tell me a story' }), { contextId, principal });

for await (const { payload } of run.events([Token])) process.stdout.write(payload.text);

const outcome = await run.outcome();
if (outcome.status === 'failed') console.error(outcome.error);
// #endregion follow

// #region once
const payment = await app.start(Question.make({ text: 'Order 4711 is paid' }), {
  contextId,
  idempotencyKey: webhook.id,
});
if (payment.duplicate) console.log('This webhook came before');
// #endregion once

// #region busy
// A question of the user stops what goes on. Everything else waits.
const chat = AgentNetwork.setup(wireChat, {
  whenBusy: (event) => (Question.is(event) ? 'interrupt' : 'queue'),
});

// This run does not wait, whatever the network says.
await app.start(Question.make({ text: 'Hi' }), { contextId, principal, whenBusy: 'parallel' });
// #endregion busy
console.log(chat);

// #region steer
const taker = await app.start(Question.make({ text: 'Shorter, please' }), {
  contextId,
  principal,
  whenBusy: 'steer',
});
console.log(taker.runId); // of the run that has the question now
// #endregion steer

// #region reply
await app.reply(request.meta, Approved.make({ by: 'Kim' }), { principal });
// #endregion reply

// #region read
const page = await app.history({ contextId, principal }).context({ limit: 50 });
const last = await app.history({ contextId, principal }).latest([Answer.name]);
const turns = await app.fold(Conversation, { contextId, principal });
// #endregion read
console.log(page.events, last?.event, turns);

// #region conversation
const shown = await app.history({ contextId, principal }).context({ limit: 50 });

for await (const { payload } of app.events(
  { contextId, principal },
  // `{ contextId }`, when there was none yet: the place before the first event.
  { after: shown.head ?? { contextId }, events: [Question, Answer] },
)) {
  console.log(payload.text);
}
// #endregion conversation

// #region stop
process.once('SIGTERM', async () => {
  await app.stop({ drain: '30 seconds' });
  process.exit(0);
});
// #endregion stop
