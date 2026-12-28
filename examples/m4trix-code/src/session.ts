import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AgentNetworkStore,
  createInMemoryNetworkStore,
  principalNamespace,
} from '@m4trix/core';
import { openFileNetworkStore } from './file-store.js';

/** A conversation, and the store its events are in. */
export type Session = {
  readonly store: AgentNetworkStore;
  /** The current conversation: its events are stored under this `contextId`. */
  readonly contextId: string;
  /** `true` when the directory held a session already: the conversation continues. */
  readonly resumed: boolean;
  /** Starts a new conversation in the same store, also for the next start; resolves to its id. */
  newContext(): Promise<string>;
};

/** A session that ends with the process. */
export function memorySession(): Session {
  return sessionOf(createInMemoryNetworkStore(), undefined, async () => {});
}

/**
 * Opens the session in `dir` (created when missing), or starts one there: the conversation
 * survives the process (`--session <dir>`).
 *
 * - `events.jsonl`: the network's store (`openFileNetworkStore`), every durable event of every
 *   conversation of the session.
 * - `session.json`: `{ "contextId": … }`, the conversation the next start continues. `/clear`
 *   starts a new one; the old one stays in the store.
 *
 * One process per session at a time (see `FileNetworkStore`).
 */
export async function openSession(dir: string): Promise<Session> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'session.json');
  const stored = await loadContextId(file);
  const store = await openFileNetworkStore(join(dir, 'events.jsonl'));
  if (stored !== undefined) await refuseOldEvents(dir, store, stored);
  const session = sessionOf(store, stored, (contextId) => saveContextId(file, contextId));
  if (stored === undefined) await saveContextId(file, session.contextId);
  return session;
}

function sessionOf(
  store: AgentNetworkStore,
  stored: string | undefined,
  save: (contextId: string) => Promise<void>,
): Session {
  let contextId = stored ?? crypto.randomUUID();
  return {
    store,
    get contextId() {
      return contextId;
    },
    resumed: stored !== undefined,
    async newContext() {
      const next = crypto.randomUUID();
      await save(next);
      contextId = next;
      return next;
    },
  };
}

/** Before it was built on `LoopAgent`, this program had events of its own. */
async function refuseOldEvents(dir: string, store: AgentNetworkStore, contextId: string) {
  const key = { namespace: principalNamespace(undefined), contextId };
  const { events } = await store.readContext(key, { names: ['user-prompt'], limit: 1 });
  if (events.length === 0) return;
  throw new Error(
    `${dir} was written by an older version of m4trix-code, and this one cannot read its ` +
      'conversation. Nothing was changed. Start a new session in another directory.',
  );
}

/** Writes `session.json` whole or not at all: a crash leaves the old one. */
async function saveContextId(file: string, contextId: string): Promise<void> {
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ contextId })}\n`, { flush: true });
  await rename(temporary, file);
}

async function loadContextId(file: string): Promise<string | undefined> {
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let contextId: unknown;
  try {
    contextId = (JSON.parse(content) as { contextId?: unknown }).contextId;
  } catch {
    contextId = undefined;
  }
  if (typeof contextId !== 'string' || contextId === '') {
    throw new Error(`${file} is not an m4trix-code session (expected {"contextId": "…"}).`);
  }
  return contextId;
}
