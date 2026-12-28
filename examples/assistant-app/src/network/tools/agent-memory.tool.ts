import { S, Tool } from '@m4trix/core';
import { AgentMemory, MemoryRecord, SubAgentRecord } from '../dependency-layers/agent-memory.js';

const listMemories = Tool.of({
  name: 'listMemories',
  description: 'List long-lived assistant memories stored in agent memory.',
})
  .input(S.Struct({}))
  .output(S.Struct({ memories: S.Array(MemoryRecord) }))
  .dependsOn(AgentMemory)
  .define(async ({ layers }) => ({ memories: await layers.AgentMemory.listMemories() }));

const writeMemory = Tool.of({
  name: 'writeMemory',
  description: 'Create or replace a long-lived assistant memory by id.',
})
  .input(S.Struct({ id: S.String, title: S.String, content: S.String }))
  .output(S.Struct({ memory: MemoryRecord }))
  .dependsOn(AgentMemory)
  .define(async ({ input, layers }) => ({ memory: await layers.AgentMemory.writeMemory(input) }));

const readSystemPrompt = Tool.of({
  name: 'readSystemPrompt',
  description: 'Read the persisted assistant system prompt memory file.',
})
  .input(S.Struct({}))
  .output(S.Struct({ systemPrompt: S.String }))
  .dependsOn(AgentMemory)
  .define(async ({ layers }) => ({ systemPrompt: await layers.AgentMemory.loadSystemPrompt() }));

const writeSystemPrompt = Tool.of({
  name: 'writeSystemPrompt',
  description: 'Replace the persisted assistant system prompt memory file.',
})
  .input(S.Struct({ contents: S.String }))
  .output(S.Struct({ written: S.Boolean }))
  .dependsOn(AgentMemory)
  .define(async ({ input, layers }) => {
    await layers.AgentMemory.writeSystemPrompt(input.contents);
    return { written: true };
  });

const listSubAgents = Tool.of({
  name: 'listSubAgents',
  description: 'List stored sub-agent definitions from agent memory.',
})
  .input(S.Struct({}))
  .output(S.Struct({ subAgents: S.Array(SubAgentRecord) }))
  .dependsOn(AgentMemory)
  .define(async ({ layers }) => ({ subAgents: await layers.AgentMemory.listSubAgents() }));

const writeSubAgent = Tool.of({
  name: 'writeSubAgent',
  description: 'Create or replace a stored sub-agent definition by id.',
})
  .input(S.Struct({ id: S.String, name: S.String, description: S.String, systemPrompt: S.String }))
  .output(S.Struct({ subAgent: SubAgentRecord }))
  .dependsOn(AgentMemory)
  .define(async ({ input, layers }) => ({
    subAgent: await layers.AgentMemory.writeSubAgent(input),
  }));

export const agentMemoryTools = [
  listMemories,
  writeMemory,
  readSystemPrompt,
  writeSystemPrompt,
  listSubAgents,
  writeSubAgent,
] as const;
