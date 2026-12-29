import type * as Duration from 'effect/Duration';
import { LONGEST_TIMER, letGoOfTimer, someMillisOf } from '../../duration.js';
import type { AgentNetworkStore } from './agent-network-store.js';
import type { RunLedger } from './run-ledger.js';

/** The default of `storeTimeout`: how long a network waits for one answer of its store. */
export const DEFAULT_STORE_TIMEOUT: Duration.Input = '10 seconds';

/**
 * The store of the network did not answer within `storeTimeout`. `history`, `app.history` and folds
 * reject with it. For an event that could not be stored it is the `cause` of the
 * `NetworkStoreError`.
 *
 * What was asked of the store may have been done all the same.
 */
export class StoreTimeoutError extends Error {
  readonly _tag = 'StoreTimeoutError' as const;

  constructor(
    /** What the store was asked: the name of the method, such as `readContext`. */
    readonly call: string,
    readonly timeoutMs: number,
  ) {
    super(`The store did not answer "${call}" within ${timeoutMs}ms`);
    this.name = 'StoreTimeoutError';
  }
}

/** What the store may still answer to the calls that were given up. */
const late = new WeakMap<StoreTimeoutError, Promise<unknown>>();

/**
 * The answer to the call that `error` gave up, for who has to know what came of it; `undefined` for
 * any other error. It may never come.
 */
export const lateAnswerTo = (error: unknown): Promise<unknown> | undefined =>
  error instanceof StoreTimeoutError ? late.get(error) : undefined;

/**
 * `store`, for the runtime: a call that takes longer than `timeout` rejects with a
 * `StoreTimeoutError`, and what the store answers later is ignored. Its own errors pass as they are,
 * those it throws at once as rejections.
 */
export function boundStore(store: AgentNetworkStore, timeout: Duration.Input): AgentNetworkStore {
  const timeoutMs = someMillisOf(timeout, 'AgentNetwork.setup: storeTimeout');
  // More than a timer can wait, and than anybody does.
  if (timeoutMs > LONGEST_TIMER) return store;

  const bounded =
    <Args extends unknown[], Answer>(call: string, ask: (...args: Args) => Promise<Answer>) =>
    async (...args: Args): Promise<Answer> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = ask(...args);
      const tooLate = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new StoreTimeoutError(call, timeoutMs);
          late.set(error, answer);
          reject(error);
        }, timeoutMs);
        // A run keeps the process alive while it goes on. When it is over, nobody waits for these.
        if (call === 'append' || call.startsWith('runs.')) letGoOfTimer(timer);
      });
      try {
        return await Promise.race([answer, tooLate]);
      } finally {
        clearTimeout(timer);
      }
    };

  const boundLedger = (runs: RunLedger): RunLedger => ({
    durable: runs.durable,
    open: bounded('runs.open', (...args) => runs.open(...args)),
    get: bounded('runs.get', (...args) => runs.get(...args)),
    find: bounded('runs.find', (...args) => runs.find(...args)),
    close: bounded('runs.close', (...args) => runs.close(...args)),
    note: bounded('runs.note', (...args) => runs.note(...args)),
    notes: bounded('runs.notes', (...args) => runs.notes(...args)),
    send: bounded('runs.send', (...args) => runs.send(...args)),
    heartbeat: bounded('runs.heartbeat', (...args) => runs.heartbeat(...args)),
    claim: bounded('runs.claim', (...args) => runs.claim(...args)),
    owned: bounded('runs.owned', (...args) => runs.owned(...args)),
    release: bounded('runs.release', (...args) => runs.release(...args)),
    ...(runs.releaseRun && {
      releaseRun: bounded('runs.releaseRun', runs.releaseRun.bind(runs)),
    }),
  });

  const { readLatest, readEnds, deleteContext, check, runs } = store;
  return {
    append: bounded('append', (...args) => store.append(...args)),
    readRun: bounded('readRun', (...args) => store.readRun(...args)),
    readContext: bounded('readContext', (...args) => store.readContext(...args)),
    ...(readLatest && { readLatest: bounded('readLatest', readLatest.bind(store)) }),
    ...(readEnds && { readEnds: bounded('readEnds', readEnds.bind(store)) }),
    ...(deleteContext && { deleteContext: bounded('deleteContext', deleteContext.bind(store)) }),
    ...(check && { check: bounded('check', check.bind(store)) }),
    ...(runs && { runs: boundLedger(runs) }),
  };
}
