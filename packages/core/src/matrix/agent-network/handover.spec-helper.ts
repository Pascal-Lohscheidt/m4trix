import { Schema as S } from 'effect';
import { expect } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, createDoor, soon } from './processes.spec-helper.js';
import {
  type Deployment,
  deployment,
  type ProcessOptions,
  waitUntil,
} from './recovery.spec-helper.js';

export const Go = AgentNetworkEvent.of('go', S.Struct({}));
export const Draft = AgentNetworkEvent.of('draft', S.Struct({ by: S.String }));
export const Done = AgentNetworkEvent.of('done', S.Struct({ by: S.String }));
export const Word = AgentNetworkEvent.of('word', S.Struct({ text: S.String }));

export type Context = {
  readonly emit: (event: { name: string; payload: unknown }) => void;
  readonly signal: AbortSignal;
  readonly attempt: number;
  readonly once: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
};
export type Work = (context: Context) => Promise<unknown> | unknown;

/** A writer that says it has a draft, and an editor who does `work` and says that all is done. */
export const staff = (by: string, work: Work = () => {}) => [
  Agent.of('writer')
    .listensTo([Go])
    .emits([Draft])
    .logic(({ emit }) => emit(Draft.make({ by }))),
  Agent.of('editor')
    .listensTo([Draft])
    .emits([Done, Word])
    .logic(async (context) => {
      await work(context as never);
      context.emit(Done.make({ by }));
    }),
];

/** Resolves when `signal` aborts: with that, an agent is through. */
export const untilAborted = ({ signal }: Pick<Context, 'signal'>): Promise<never> =>
  new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

/** Two processes, the first of which is at `work` in the run `r`. */
export async function atWork(work: Work, options: ProcessOptions = {}, servers = deployment()) {
  const door = createDoor();
  const editing: Work = (context) => {
    door.open();
    return work(context);
  };
  const old = await servers.start(staff('old', editing), options);
  const run = await old.app.start(Go.make({}), { contextId, runId: 'r' });
  await soon(door.opened);
  const next = await servers.start(staff('new'), options);
  return { servers, old, next, run };
}

export const wholeLog = ['go', 'draft', 'run.recovered', 'done', 'run.completed'];

/** Waits until this is the log of the conversation. */
export const untilLogged = (
  { log }: Deployment,
  names: readonly string[],
  conversation = contextId,
): Promise<void> => waitUntil(async () => expect(await log(conversation)).toEqual(names));

/** Waits until the run is over, and lets no more time pass than that takes. */
export const untilRunEnds = ({ record }: Deployment, runId = 'r'): Promise<void> =>
  waitUntil(async () => expect(await record(runId)).toMatchObject({ open: false }));

/** Resolves with how long that took. */
export async function timeOf(work: () => Promise<unknown>): Promise<number> {
  const startedAt = Date.now();
  await soon(work());
  return Date.now() - startedAt;
}
