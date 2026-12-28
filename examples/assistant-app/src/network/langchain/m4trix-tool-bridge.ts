import type { BoundTool } from '@m4trix/core';
import { type ToolRuntime, tool } from 'langchain';
import { ToolFinished, ToolStarted } from '../events.js';

export type EmitToolEvent = (
  event: ReturnType<typeof ToolStarted.make> | ReturnType<typeof ToolFinished.make>,
) => void;

/** The tools of a m4trix agent as LangChain tools. */
export function toLangChainTools(tools: ReadonlyArray<BoundTool>, emit: EmitToolEvent) {
  return tools.map((bound) => {
    const { name, description, parameters } = bound.toJsonSchema();

    return tool(
      async (input, { toolCallId, signal }: ToolRuntime) => {
        emit(ToolStarted.make({ toolCallId, toolName: name }));
        const result = await bound.executeForModel(input, { toolCallId, signal });
        const error = result.ok ? undefined : result.error.message;
        emit(ToolFinished.make({ toolCallId, toolName: name, error }));
        // The model reads an error like a result, and can try something else.
        return result.ok ? JSON.stringify(result.output) : `Error: ${error}`;
      },
      { name, description, schema: parameters },
    );
  });
}
