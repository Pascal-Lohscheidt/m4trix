import { ChatOpenAI } from '@langchain/openai';
import type { BoundTool, RunTraceScope } from '@m4trix/core';
import { createAgent } from 'langchain';
import { tracer } from '../../tracing/setup.js';
import { type EmitToolEvent, toLangChainTools } from './m4trix-tool-bridge.js';

export type ReactAgentOptions = {
  systemPrompt: string;
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>;
  tools: ReadonlyArray<BoundTool>;
  /** Tells when a tool starts and finishes. */
  emit: EmitToolEvent;
  onText?: (delta: string) => void;
  tracing: RunTraceScope;
  /** Stops the model and the tools when the turn is over. */
  signal: AbortSignal;
};

/** Lets a LangChain agent call the model and the tools until it has an answer: its text. */
export async function runReactAgent(options: ReactAgentOptions): Promise<string> {
  const { systemPrompt, messages, tools, emit, onText, tracing, signal } = options;
  const agent = createAgent({
    model: new ChatOpenAI({ model: process.env.OPENAI_MODEL ?? 'gpt-5.4', streaming: true }),
    tools: toLangChainTools(tools, emit),
    systemPrompt,
    name: 'react-agent',
  });

  let answer = '';
  try {
    const stream = await agent.stream(
      { messages: [...messages] },
      {
        streamMode: 'messages',
        signal,
        // Puts what LangChain traces under this agent in the trace.
        callbacks: [tracer.childOf(tracing.runId)],
      },
    );
    for await (const [message, { langgraph_node: node }] of stream) {
      if (node === 'tools' || !message.text) continue; // results of tools are messages too
      answer += message.text;
      onText?.(message.text);
    }
    return answer;
  } finally {
    await tracing.flush();
  }
}
