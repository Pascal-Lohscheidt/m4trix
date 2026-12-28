import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ChatModel, LoopAgent, type ModelRetry } from '@m4trix/core';
import { codingTools, edited, editFileTool, writeFileTool } from './tools.js';

/** What the project itself says about how to work in it. */
export async function loadInstructions(root: string): Promise<string> {
  const files = ['CLAUDE.md', 'AGENTS.md', join('.claude', 'CLAUDE.md')];
  const found = await Promise.all(
    files.map((file) =>
      readFile(join(root, file), 'utf8').then(
        (content) => `# ${file}\n${content.trim()}`,
        () => '',
      ),
    ),
  );
  return found.filter(Boolean).join('\n\n');
}

const systemPrompt = (root: string, instructions: string): string =>
  `You are m4trix-code, a terminal coding agent. You help the user with software engineering tasks in their workspace.
Workspace root: ${root}. All tool paths are relative to it.

How to work:
- Explore before changing: use list_files, grep and read_file to understand the relevant code.
- Make focused, minimal changes with edit_file (read the file first; old_string must match exactly). Use write_file only for new files.
- Match the surrounding code style. Do not add unrelated changes.
- Verify your work with bash (typecheck, tests) when the project offers a way to.
- You may call several independent tools in one step.
- When the user refuses a call, do not try the same again: ask how to go on, or do it differently.
- When done, reply with a short summary of what you changed and how you verified it. No tool calls in that final reply.${
    instructions && `\n\nProject instructions:\n${instructions}`
  }`;

export type CoderOptions = {
  model: ChatModel;
  /** The directory it works in, for the prompt. The tools get it as the layer `Workspace`. */
  root: string;
  instructions: string;
  /** How many times the model may be called in a turn. */
  maxSteps: number;
  /** How many tokens a request may take. */
  contextTokens: number;
  /** The model did not answer, and is asked again. */
  onRetry: (retry: ModelRetry) => void;
  /** The conversation got too long: the model is asked to summarize its older part. */
  onSummary: () => void;
};

/** The agent: a model that calls the coding tools until it has an answer. */
export const createCoder = ({
  model,
  root,
  instructions,
  onRetry,
  onSummary,
  ...limits
}: CoderOptions) =>
  LoopAgent.of('coder', {
    model,
    system: systemPrompt(root, instructions),
    tools: codingTools,
    ...limits,
    retry: { onRetry },
    // The model itself, but the terminal gets to know what it is waiting for.
    summaryModel: {
      id: model.id,
      stream: (request, options) => {
        onSummary();
        return model.stream(request, options);
      },
    },
    // Nobody has to be asked about a change that cannot work: the model is told at once.
    beforeTool: (call, { layers }) => {
      const write = call.inputOf(writeFileTool);
      const edit = call.inputOf(editFileTool);
      try {
        if (write) layers.Workspace.resolve(write.path);
        if (edit) edited(layers.Workspace, edit);
      } catch (error) {
        return { refuse: (error as Error).message };
      }
    },
  });
