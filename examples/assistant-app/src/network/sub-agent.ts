import { Agent } from '@m4trix/core';
import { sharedTools } from './assistant-tools.js';
import { AgentMemory, describeMemory } from './dependency-layers/agent-memory.js';
import {
  SubAgentTaskCompleted,
  SubAgentTaskFailed,
  SubAgentTaskRequested,
  ToolFinished,
  ToolStarted,
} from './events.js';
import { runReactAgent } from './langchain/react-agent.js';

const SYSTEM_PROMPT = `You are a background sub-agent. Complete the task described in the user message using the available tools. Be thorough but concise in your final answer.`;

/** Does what the tool `spawnSubAgent` asks for, with the tools of the assistant. */
export const subAgent = Agent.of('sub-agent')
  .listensTo([SubAgentTaskRequested])
  .emits([ToolStarted, ToolFinished])
  .emits([SubAgentTaskCompleted, SubAgentTaskFailed], { reply: true })
  .dependsOn(AgentMemory)
  .tools(sharedTools)
  .logic(async ({ triggerEvent, layers, tools, emit, tracing, signal }) => {
    try {
      const result = await runReactAgent({
        systemPrompt: `${SYSTEM_PROMPT}\n\n${await describeMemory(layers.AgentMemory)}`,
        messages: [{ role: 'user', content: triggerEvent.payload.prompt }],
        tools: tools.toTools(),
        emit,
        tracing,
        signal,
      });
      emit(SubAgentTaskCompleted.make({ result }));
    } catch (error) {
      // Thrown, it would end the whole turn. This way the assistant hears of it and can go on.
      emit(SubAgentTaskFailed.make({ error: String(error) }));
    }
  });
