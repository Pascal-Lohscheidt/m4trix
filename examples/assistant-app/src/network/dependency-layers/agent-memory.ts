import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DependencyLayer, S } from '@m4trix/core';

const DEFAULT_SYSTEM_PROMPT = `# Assistant Memory

Use stored memories when they are relevant. Keep this file short and update it when long-lived guidance changes.
`;

export const MemoryRecord = S.Struct({
  id: S.String,
  title: S.String,
  content: S.String,
  updatedAt: S.String,
});
type MemoryRecord = typeof MemoryRecord.Type;

export const SubAgentRecord = S.Struct({
  id: S.String,
  name: S.String,
  description: S.String,
  systemPrompt: S.String,
  updatedAt: S.String,
});
type SubAgentRecord = typeof SubAgentRecord.Type;

/** What the assistant remembers beyond a conversation. */
export type AgentMemoryStore = {
  loadSystemPrompt: () => Promise<string>;
  writeSystemPrompt: (contents: string) => Promise<void>;
  listMemories: () => Promise<ReadonlyArray<MemoryRecord>>;
  writeMemory: (memory: Omit<MemoryRecord, 'updatedAt'>) => Promise<MemoryRecord>;
  listSubAgents: () => Promise<ReadonlyArray<SubAgentRecord>>;
  writeSubAgent: (subAgent: Omit<SubAgentRecord, 'updatedAt'>) => Promise<SubAgentRecord>;
};

export const AgentMemory = DependencyLayer.of({ name: 'AgentMemory' }).define<AgentMemoryStore>();

/** The memory as a part of the system prompt. */
export async function describeMemory(memory: AgentMemoryStore): Promise<string> {
  const memories = await memory.listMemories();
  return [
    '## Persisted Agent Memory',
    `### System Prompt Memory\n${(await memory.loadSystemPrompt()).trim()}`,
    ...memories.map(({ id, title, content }) => `### Memory ${id}: ${title}\n${content}`),
  ].join('\n\n');
}

/** Keeps the memory in files under `directory`, which you can read and edit. */
export class FsAgentMemory implements AgentMemoryStore {
  readonly #systemPromptPath: string;
  readonly #memoriesPath: string;
  readonly #subAgentsPath: string;

  constructor(directory: string) {
    this.#systemPromptPath = join(directory, 'system-prompt.md');
    this.#memoriesPath = join(directory, 'memories', 'index.json');
    this.#subAgentsPath = join(directory, 'sub-agents', 'index.json');
  }

  loadSystemPrompt() {
    return read(this.#systemPromptPath, DEFAULT_SYSTEM_PROMPT);
  }

  writeSystemPrompt(contents: string) {
    return write(this.#systemPromptPath, contents);
  }

  listMemories() {
    return readRecords<MemoryRecord>(this.#memoriesPath);
  }

  writeMemory(memory: Omit<MemoryRecord, 'updatedAt'>) {
    return writeRecord<MemoryRecord>(this.#memoriesPath, memory);
  }

  listSubAgents() {
    return readRecords<SubAgentRecord>(this.#subAgentsPath);
  }

  writeSubAgent(subAgent: Omit<SubAgentRecord, 'updatedAt'>) {
    return writeRecord<SubAgentRecord>(this.#subAgentsPath, subAgent);
  }
}

async function read(path: string, fallback: string): Promise<string> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  });
}

async function write(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, 'utf8');
}

async function readRecords<T>(path: string): Promise<T[]> {
  return JSON.parse(await read(path, '[]'));
}

/** Adds a record to those in the file, or replaces the one with its id. */
async function writeRecord<T extends { id: string; updatedAt: string }>(
  path: string,
  record: Omit<T, 'updatedAt'>,
): Promise<T> {
  const next = { ...record, updatedAt: new Date().toISOString() } as T;
  const others = (await readRecords<T>(path)).filter(({ id }) => id !== next.id);
  const all = [...others, next].sort((a, b) => a.id.localeCompare(b.id));
  await write(path, `${JSON.stringify(all, null, 2)}\n`);
  return next;
}
