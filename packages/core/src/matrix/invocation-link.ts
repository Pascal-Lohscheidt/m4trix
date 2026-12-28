import type { StoredEvent } from './agent-network/stores/agent-network-store.js';
import type { Once } from './once.js';

/**
 * What an agent and its tools have from the runtime and nobody passes on by hand. It comes along with
 * the `emit` and the `ask` that the runtime makes for an invocation: in a test, where somebody else
 * made those, there is none of it.
 */
export type InvocationLink = {
  /**
   * The id of a tool call that was given none. When the invocation is run again, a call with the same
   * input gets the same one.
   */
  readonly callIdOf: (toolName: string, input: unknown) => string;
  /** The steps of `ctx.once`, for the agent and its tools. */
  readonly once: Once;
  /**
   * Resolves when all that the agent and its tools have emitted so far is in the store. Rejects when
   * some of it never gets there, as the run is over.
   */
  readonly stored: () => Promise<void>;
  /**
   * What the store has by now of the run that the call of a tool had begun with `ctx.run` in a process
   * before this one. `undefined` when there was none.
   */
  readonly begunBefore: (toolCallId: string) => Promise<ReadonlyArray<StoredEvent>> | undefined;
  /**
   * Whether nobody will ever say that the detached run `runId` is over, if it is, as it was begun by a
   * process that is gone. Only there for a store without a record of runs: with one, others say it.
   */
  readonly isForgotten: ((runId: string) => boolean) | undefined;
};

const links = new WeakMap<object, InvocationLink>();
/** By what the logic of an agent or of a tool gets. */
const behind = new WeakMap<object, InvocationLink>();

/**
 * @internal `fn`, an `emit` or `ask` of the runtime's own. A tool that uses it passes on for which
 * call it does that; what somebody made by hand gets no more than it asks for.
 */
export function linkedTo<F extends object>(fn: F, link: InvocationLink): F {
  links.set(fn, link);
  return fn;
}

/** @internal The invocation that `fn` was made for by the runtime, if it was. */
export const linkOf = (fn: object | undefined): InvocationLink | undefined => fn && links.get(fn);

/** @internal `fn` as the logic of an agent or a tool gets it, which has the invocation of `raw`. */
export function madeFrom<F extends object>(raw: object | undefined, fn: F): F {
  const link = linkOf(raw);
  if (link) behind.set(fn, link);
  return fn;
}

/**
 * @internal The invocation behind what the logic of an agent or a tool has got. It is not `linkOf`, so
 * that a tool which somebody binds with that gets no more than they pass on.
 */
export const linkBehind = (fn: object): InvocationLink | undefined => behind.get(fn);
