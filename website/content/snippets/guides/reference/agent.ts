import { AgentNetworkEvent, ContextFold, S, Tool } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const Approval = AgentNetworkEvent.of('approval', S.Struct({ approved: S.Boolean }));
const Refused = AgentNetworkEvent.of('refused', S.Struct({ why: S.String }));
const ApprovalWanted = AgentNetworkEvent.of('approval-wanted', S.Struct({ text: S.String }));
const Conversation = ContextFold.of('conversation')
  .initial((): ReadonlyArray<string> => [])
  .on(Question, (turns, { payload }) => [...turns, payload.text]);
const search = Tool.of({ name: 'search', description: 'Search the docs' })
  .input(S.Struct({ query: S.String }))
  .output(S.String)
  .define(({ input }) => input.query);
interface Database {
  find(text: string): Promise<string>;
}
declare const database: Database;

// #region first
import { Agent } from '@m4trix/core';

const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
  });
// #endregion first

// #region all
const assistant = Agent.of('assistant')
  .params(S.Struct({ tone: S.Literals(['short', 'friendly']) }))
  .listensTo([Question])
  .emits([Answer, ApprovalWanted])
  .tools(search)
  .folds([Conversation])
  .concurrency(20)
  .logic(async ({ params, tools, folds, emit }) => {
    const turns = await folds.conversation();
    const [lookup] = tools.toTools();
    const found = await lookup?.execute({ query: turns.at(-1) });
    emit(Answer.make({ text: `${params.tone}: ${found}` }));
  });

export const short = assistant.produce({ tone: 'short' });
export const friendly = assistant.produce({ tone: 'friendly' }, { name: 'assistant-friendly' });
// #endregion all

// #region ask
export const deployer = Agent.of('deployer')
  .listensTo([Question])
  .emits([ApprovalWanted, Answer])
  .logic(async ({ triggerEvent, ask, emit }) => {
    // One reply: its payload.
    const { approved } = await ask(ApprovalWanted.make({ text: 'Deploy?' }), Approval);
    // Several: the event. Its name says which one came.
    const reply = await ask(ApprovalWanted.make({ text: 'Sure?' }), [Approval, Refused], {
      timeout: '5 minutes',
    });
    if (reply.name === 'refused') console.log(reply.payload.why);
    emit(Answer.make({ text: `${triggerEvent.payload.text}: ${approved}` }));
  });
// #endregion ask

// #region invoke
const emitted: unknown[] = [];

await answerer.produce().invoke({
  triggerEvent: Question.makeBound({}, { text: 'Hi' }),
  emit: (event) => emitted.push(event),
});
// #endregion invoke

// #region layer
import { AgentNetwork, DependencyLayer } from '@m4trix/core';

const Db = DependencyLayer.of({ name: 'Db' }).define<Database>();

const reader = Agent.of('reader')
  .listensTo([Question])
  .emits([Answer])
  .dependsOn(Db)
  .logic(async ({ triggerEvent, layers, emit }) => {
    emit(Answer.make({ text: await layers.Db.find(triggerEvent.payload.text) }));
  });

const network = AgentNetwork.dependsOn(Db).setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(reader).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Answer);
});

const app = await network.start({ layers: { Db: Db.make(database) } });
// #endregion layer
void app;

// #region layer-config
const Search = DependencyLayer.of({
  name: 'Search',
  config: S.Struct({ limit: S.Number }),
}).define<Database>();

export const layer = Search.make({ find: (text) => database.find(text), config: { limit: 10 } });
layer.config.limit; // 10
// #endregion layer-config
