import { once } from 'node:events';
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { AgentNetworkStore } from './agent-network-store.js';
import { RunFencedError, type RunLedger } from './run-ledger.js';

/**
 * One store for several processes, without a database: the spec has it, in memory, and the
 * processes it starts and kills ask for it over a local connection. Calls and answers are lines of
 * JSON, so a call is on its way for a while, as with a database, and may arrive although the caller
 * is gone.
 */

type SharedStore = AgentNetworkStore & { readonly runs: RunLedger };
type Call = { readonly id: number; readonly method: string; readonly args: readonly unknown[] };
type Answer = {
  readonly id: number;
  readonly value?: unknown;
  readonly error?: { readonly message: string; readonly fencedRunId?: string };
};

const HOST = '127.0.0.1';
const lineOf = (message: Call | Answer): string => `${JSON.stringify(message)}\n`;

/** Calls `take` for each line; a connection that breaks is closed, which says enough. */
function readLines(socket: Socket, take: (line: string) => void): void {
  const lines = createInterface({ input: socket }).on('line', take);
  for (const source of [socket, lines]) source.on('error', () => {});
}

/** Lets other processes use `store` (`connectStore(port)`) until it is closed. */
export async function serveStore(
  store: SharedStore,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const answerTo = async ({ id, method, args }: Call): Promise<Answer> => {
    try {
      const [owner, name] = method.startsWith('runs.')
        ? [store.runs, method.slice('runs.'.length)]
        : [store, method];
      const call = (owner as unknown as Record<string, (...args: unknown[]) => unknown>)[name];
      return { id, value: await call?.(...args) };
    } catch (error) {
      const fencedRunId = error instanceof RunFencedError ? error.runId : undefined;
      return { id, error: { message: (error as Error).message, fencedRunId } };
    }
  };
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    readLines(socket, (line) => {
      // The last one of a killed process may be cut off: that call did not arrive.
      if (!line.endsWith('}')) return;
      void answerTo(JSON.parse(line) as Call).then((answer) => {
        if (socket.writable) socket.write(lineOf(answer));
      });
    });
  });
  server.listen(0, HOST);
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of open) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

/** The store that `serveStore` offers at `port`, for as long as it is connected. */
export function connectStore(port: number): SharedStore & { readonly disconnect: () => void } {
  const socket = createConnection({ port, host: HOST });
  const waiting = new Map<number, (answer: Answer) => void>();
  let calls = 0;
  readLines(socket, (line) => {
    const answer = JSON.parse(line) as Answer;
    waiting.get(answer.id)?.(answer);
    waiting.delete(answer.id);
  });
  socket.on('close', () => {
    for (const [id, answer] of waiting) answer({ id, error: { message: 'The store is gone' } });
    waiting.clear();
  });

  const send = async (method: string, args: readonly unknown[]): Promise<never> => {
    if (socket.destroyed) throw new Error('The store is gone');
    const id = ++calls;
    // JSON has no `undefined`: an argument left out stays left out.
    const given = args.filter((arg) => arg !== undefined);
    const answer = await new Promise<Answer>((resolve) => {
      waiting.set(id, resolve);
      socket.write(lineOf({ id, method, args: given }));
    });
    const { value, error } = answer;
    if (error?.fencedRunId !== undefined) throw new RunFencedError(error.fencedRunId);
    if (error) throw new Error(error.message);
    return value as never;
  };
  const call =
    (method: string) =>
    (...args: readonly unknown[]): Promise<never> =>
      send(method, args);
  return {
    append: call('append'),
    readRun: call('readRun'),
    readContext: call('readContext'),
    readLatest: call('readLatest'),
    readEnds: async (keys) => {
      const ends: ReadonlyArray<string | null> = await call('readEnds')(keys);
      return ends.map((end) => end ?? undefined);
    },
    deleteContext: call('deleteContext'),
    runs: {
      durable: true,
      open: call('runs.open'),
      get: call('runs.get'),
      find: call('runs.find'),
      close: call('runs.close'),
      note: call('runs.note'),
      notes: call('runs.notes'),
      send: call('runs.send'),
      heartbeat: call('runs.heartbeat'),
      claim: call('runs.claim'),
      owned: call('runs.owned'),
      release: call('runs.release'),
      releaseRun: call('runs.releaseRun'),
    },
    disconnect: () => socket.destroy(),
  };
}
