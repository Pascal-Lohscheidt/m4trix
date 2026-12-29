// #region search
import { DependencyLayer } from '@m4trix/core';

/** Your search: a vector store, Postgres, Elasticsearch, … */
const Docs = DependencyLayer.of({ name: 'Docs' }).define<{
  search(query: string, limit: number): Promise<Array<{ title: string; text: string }>>;
}>();
// #endregion search

// #region tool
import { type ChatModel, LoopAgent, S, Tool } from '@m4trix/core';

const searchDocs = Tool.of({
  name: 'search_docs',
  description: 'Searches the manual. Use it before you answer a question about the product.',
})
  .dependsOn(Docs)
  .input(S.Struct({ query: S.String }))
  .output(S.Array(S.Struct({ title: S.String, text: S.String })))
  .define(({ input, layers }) => layers.Docs.search(input.query, 5));

export const chat = (model: ChatModel) =>
  LoopAgent.of('manual', {
    model,
    system: 'Answer from the manual only, and name the page you used.',
    tools: [searchDocs],
  });
// #endregion tool

// #region first
import { Agent, AgentNetworkEvent, completeModel } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of(
  'answer',
  S.Struct({ text: S.String, sources: S.Array(S.String) }),
);

export const answerer = (model: ChatModel) =>
  Agent.of('answerer')
    .listensTo([Question])
    .emits([Answer])
    .dependsOn(Docs)
    .logic(async ({ triggerEvent, layers, emit, signal, reportUsage }) => {
      const question = triggerEvent.payload.text;
      const pages = await layers.Docs.search(question, 5);
      const { text, usage } = await completeModel(
        model,
        {
          system: `Answer from these pages only.\n\n${JSON.stringify(pages)}`,
          messages: [{ role: 'user', content: question }],
        },
        { signal },
      );
      reportUsage(usage);
      emit(Answer.make({ text, sources: pages.map((page) => page.title) }));
    });
// #endregion first

// #region run
import { AgentNetwork, AssistantMessage, UserMessage } from '@m4trix/core';
import { scriptedModel } from '@m4trix/core/testing';

const manual = [
  { title: 'Batteries', text: 'The lamp takes two AA batteries.' },
  { title: 'Warranty', text: 'The warranty is two years.' },
];
const docs = Docs.make({
  search: async (query, limit) =>
    manual.filter((page) => query.toLowerCase().includes(page.title.toLowerCase())).slice(0, limit),
});

const app = await LoopAgent.network(
  chat(
    scriptedModel([
      { toolCalls: [{ toolName: 'search_docs', input: { query: 'warranty' } }] },
      'Two years (page “Warranty”).',
    ]),
  ),
).start({ layers: { Docs: docs } });
const { text } = await app.run(UserMessage.make({ text: 'How long is the warranty?' }), {
  until: AssistantMessage,
});
console.log(text);
await app.stop();
// #endregion run

const oneAnswer = await AgentNetwork.dependsOn(Docs)
  .setup(({ mainChannel, registerAgent }) => {
    registerAgent(answerer(scriptedModel(['Two years.'])))
      .subscribe(mainChannel)
      .publishTo(mainChannel);
  })
  .start({ layers: { Docs: docs } });
console.log(
  await oneAnswer.run(Question.make({ text: 'How long is the warranty?' }), { until: Answer }),
);
await oneAnswer.stop();
