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
};

const links = new WeakMap<object, InvocationLink>();
/** Of the `emit` that the logic of an agent gets. */
const ofLogic = new WeakMap<object, InvocationLink>();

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

/** @internal `emit` as the logic gets it: made from `raw`, that of the runtime. */
export function forLogic<F extends object>(emit: F, raw: object): F {
  const link = linkOf(raw);
  if (link) ofLogic.set(emit, link);
  return emit;
}

/**
 * @internal The invocation of an agent, by the `emit` that its logic has. It is not `linkOf`, so that a
 * tool which somebody binds with that `emit` gets no more than they pass on.
 */
export const linkOfLogic = (emit: object): InvocationLink | undefined => ofLogic.get(emit);
