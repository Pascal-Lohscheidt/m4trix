import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ChatModel, LoopAgent, subAgentTool } from '@m4trix/core';
import { codingTools, edited, editFileTool, searchTools, writeFileTool } from './tools.js';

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
- Explore before changing: use list_files, grep and read_file to understand the relevant code. When a question takes many searches, hand it to explore, several at once if they do not depend on each other.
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
};

const EXPLORER_PROMPT = `You answer questions about a code base for another agent, which cannot see what you see.
Search with list_files and grep, read what matters with read_file, several calls in one step when you can. You cannot change anything.
Answer in at most 20 lines: what you found, with paths and line numbers, and what you did not find. No long quotes of code.`;

/** An agent of its own for searches: only what it found gets into the conversation. */
const explorer = ({ model, contextTokens }: Pick<CoderOptions, 'model' | 'contextTokens'>) =>
  subAgentTool('explore', {
    description:
      'Finds something out about the code in the workspace: where it is, how it works, who uses it. For questions that take many searches.',
    model,
    system: EXPLORER_PROMPT,
    tools: searchTools,
    maxSteps: 30,
    contextTokens,
  });

/** The agent: a model that calls the coding tools until it has an answer. */
export const createCoder = ({ model, root, instructions, ...limits }: CoderOptions) =>
  LoopAgent.of('coder', {
    model,
    system: systemPrompt(root, instructions),
    tools: [...codingTools, explorer({ model, ...limits })],
    ...limits,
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
