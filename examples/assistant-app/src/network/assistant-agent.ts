import { Agent, ContextFold, S } from '@m4trix/core';
import { sharedTools } from './assistant-tools.js';
import { AgentMemory, describeMemory } from './dependency-layers/agent-memory.js';
import { Prompt, Reply, ReplyDelta, ToolFinished, ToolStarted } from './events.js';
import { runReactAgent } from './langchain/react-agent.js';
import { runCommand } from './tools/run-command.tool.js';
import { spawnSubAgent } from './tools/spawn-sub-agent.tool.js';

const SYSTEM_PROMPT = `You are a helpful assistant with access to web, filesystem, and memory tools.

- Use webSearch when you need up-to-date information or facts from the web.
- Use readWebPage when you have specific URLs and need fuller page content than search snippets.
- Prefer webSearch first; use readWebPage on URLs returned by search when snippets are insufficient.
- Use filesystem tools when the user asks you to inspect or edit local files.
- Use memory tools to persist long-lived preferences, notes, and sub-agent definitions.
- Use spawnSubAgent for complex multi-step work that benefits from an isolated background run (up to one minute).
- Use runCommand only when a shell command is truly needed; call the tool directly—the CLI approval prompt is handled by the tool, not by you asking the user first.
- Cite sources (title and URL) when using web results.`;

const Message = S.Struct({ role: S.Literals(['user', 'assistant']), content: S.String });

/** What was said so far, put together from the stored events. */
const Conversation = ContextFold.of('conversation', { state: S.Array(Message) })
  .initial(() => [])
  .on(Prompt, (messages, { payload }) => [...messages, { role: 'user', content: payload.text }])
  .on(Reply, (messages, { payload }) => [
    ...messages,
    { role: 'assistant', content: payload.text },
  ]);

export const assistant = Agent.of('assistant')
  .listensTo([Prompt])
  .emits([ReplyDelta, Reply, ToolStarted, ToolFinished])
  .folds([Conversation])
  .dependsOn(AgentMemory)
  .tools(sharedTools, spawnSubAgent, runCommand)
  .logic(async ({ folds, layers, tools, emit, tracing, signal }) => {
    const text = await runReactAgent({
      systemPrompt: `${SYSTEM_PROMPT}\n\n${await describeMemory(layers.AgentMemory)}`,
      messages: (await folds.conversation()).slice(-50),
      tools: tools.toTools(),
      emit,
      onText: (delta) => emit(ReplyDelta.make({ text: delta })),
      tracing,
      signal,
    });
    emit(Reply.make({ text }));
  });
