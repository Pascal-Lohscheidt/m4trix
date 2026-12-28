// #region agent
import { openai } from '@ai-sdk/openai';
// #endregion agent
// #region tool
import { Agent, AgentNetworkEvent, DependencyLayer, S, Tool } from '@m4trix/core';

// #endregion tool
// #region agent
import { generateText, jsonSchema, stepCountIs } from 'ai';

// #endregion agent
export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// #region tool
const Web = DependencyLayer.of({ name: 'Web' }).define<{
  search(query: string, signal: AbortSignal): Promise<Array<{ title: string; url: string }>>;
}>();

const ToolUsed = AgentNetworkEvent.of('tool-used', S.Struct({ tool: S.String, input: S.String }));

export const webSearch = Tool.of({
  name: 'web_search',
  description: 'Searches the web for up-to-date information',
})
  .input(S.Struct({ query: S.String }))
  .output(S.Struct({ results: S.Array(S.Struct({ title: S.String, url: S.String })) }))
  .dependsOn(Web)
  .emits([ToolUsed])
  .timeout('10 seconds')
  .retry({ times: 2, backoff: { base: '200 millis' } })
  .define(async ({ input, layers, emit, signal }) => {
    emit(ToolUsed.make({ tool: 'web_search', input: input.query }));
    return { results: await layers.Web.search(input.query, signal) };
  });
// #endregion tool

// #region agent
export const researcher = Agent.of('researcher')
  .listensTo([Question])
  .emits([Answer])
  .tools(webSearch)
  .logic(async ({ triggerEvent, tools, emit, signal }) => {
    const { text } = await generateText({
      model: openai('gpt-6.3-astra'),
      prompt: triggerEvent.payload.text,
      tools: tools.toAiSdk({ jsonSchema }),
      stopWhen: stepCountIs(5),
      abortSignal: signal,
    });
    emit(Answer.make({ text }));
  });
// #endregion agent

export { Web };
