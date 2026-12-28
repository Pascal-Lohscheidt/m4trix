import type { Once } from './once.js';

/**
 * What an agent and its tools have from the runtime and nobody passes on by hand. It comes along with
 * the `emit` and the `ask` that the runtime makes for an invocation: in a test, where somebody else
 * made those, there is none of it.
 */
export type InvocationLink = {
  /** The id of a tool call that was given none: the same one whenever the invocation is run again. */
  readonly callIdOf: (toolName: string) => string;
  /** The steps of `ctx.once`, for the agent and its tools. */
  readonly once: Once;
};

const links = new WeakMap<object, InvocationLink>();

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
