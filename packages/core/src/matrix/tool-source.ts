import type { ModelMessage } from './model/chat-model.js';
import type { Principal } from './principal.js';
import type { AnyToolDefinition } from './tool.js';

/** What a `ToolSource` may go by. */
export type ToolSourceContext = {
  /** The conversation so far, oldest first; empty when the caller of `tools.with` gave none. */
  readonly messages: ReadonlyArray<ModelMessage>;
  /** Who the run acts for (from `auth`); `undefined` for anonymous runs. */
  readonly principal: Principal | undefined;
  /** The agent's dependency layers, by name. */
  readonly layers: Readonly<Record<string, unknown>>;
  readonly runId: string;
  readonly contextId: string;
  /** Aborted when the run ends. */
  readonly signal: AbortSignal;
};

/**
 * Tools chosen while an agent runs instead of when it is defined: those of a server, those this
 * user may use, those found so far. `tools.with([source])` in an agent's logic asks it.
 *
 * It is asked before every model call, so keep what is slow to get. Return the tools in the same
 * order each time and new ones last: providers cache a prompt from its start, tools included.
 */
export type ToolSource = (
  ctx: ToolSourceContext,
) => ReadonlyArray<AnyToolDefinition> | Promise<ReadonlyArray<AnyToolDefinition>>;
