// #region agent
import {
  Agent,
  AgentNetworkEvent,
  type ChatModel,
  complete,
  DependencyLayer,
  type ModelMessage,
  type ModelToolResult,
  S,
} from '@m4trix/core';
import { github } from './github';

export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

export const Llm = DependencyLayer.of({
  name: 'Llm',
  config: S.Struct({}),
}).define<{ model: ChatModel }>();

export const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .dependsOn([Llm])
  .logic(async ({ triggerEvent, tools, layers, signal, emit }) => {
    const messages: ModelMessage[] = [{ role: 'user', content: triggerEvent.payload.text }];

    for (let step = 0; step < 20; step++) {
      // The tools of the agent and those of GitHub. Quick: the list is only asked for once.
      const all = await tools.with([github], { messages });
      const { message, toolCalls, text } = await complete(
        layers.Llm.model,
        { messages, tools: all.toJsonSchemas() },
        { signal },
      );
      messages.push(message);
      if (toolCalls.length === 0) return emit(Answer.make({ text }));

      const byName = new Map(all.toTools().map((tool) => [tool.schema.name, tool]));
      const results = toolCalls.map(async (call): Promise<ModelToolResult> => {
        const { toolCallId, toolName, input, invalidInput } = call;
        const answer = (output: unknown, isError: boolean): ModelToolResult => {
          return { type: 'tool-result', toolCallId, toolName, output, isError };
        };
        const tool = byName.get(toolName);
        if (!tool) return answer(`There is no tool ${toolName}`, true);
        if (invalidInput !== undefined) return answer('The input is not valid JSON', true);
        const result = await tool.executeForModel(input, { toolCallId });
        return result.ok ? answer(result.output, false) : answer(result.error.message, true);
      });
      messages.push({ role: 'tool', content: await Promise.all(results) });
    }
    throw new Error('No answer after 20 steps');
  })
  .produce({});
// #endregion agent
