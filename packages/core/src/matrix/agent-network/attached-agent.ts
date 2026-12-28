import { type Context, Effect, type Schema as S, type Scope } from 'effect';
import type { AfterCrash } from '../after-crash.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import type { AnyAgent } from './agent-network.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import type { ChannelName, ConfiguredChannel } from './channel.js';
import type { Envelope } from './envelope.js';
import type { Places } from './place.js';
import { isReservedEventName } from './reserved-events.js';
import type { RunStarter } from './run-starter.js';

/** An agent started on a plane by `startAgents`. */
export type AttachedAgent = {
  readonly agent: AnyAgent;
  readonly agentId: string;
  readonly listensTo: readonly string[];
  /** The channels it is subscribed to, and `tasks`. */
  readonly subscribedTo: ReadonlySet<ChannelName>;
  /** Its own channel (see `taskChannelOf`). */
  readonly tasks: ConfiguredChannel;
  /** `undefined` for one that came with a tool: it publishes where the agent does that this works for. */
  readonly publishesTo: readonly ConfiguredChannel[] | undefined;
  /** Caps the agent's invocations across the network's planes (`permitsOf`); absent when uncapped. */
  readonly permits: Places | undefined;
  /** How many events of one run the agent handles at once (`AgentBuilder.parallel`). */
  readonly parallel: number;
  /** What becomes of what it had begun when a process crashed (`AgentBuilder.afterCrash`). */
  readonly afterCrash: AfterCrash;
  readonly tracer: NetworkTracer;
  /** Starts the runs its invocations begin. */
  readonly starter: RunStarter;
  readonly layers: Record<string, unknown> | undefined;
  /** Scope of `startAgents`: the agent's per-run fibers live in it. */
  readonly scope: Scope.Scope;
  /**
   * Context of `startAgents` (tracer, log level, current span, ...). Per-run fibers run with it
   * rather than with that of whichever publisher happened to fork them.
   */
  readonly context: Context.Context<never>;
  /** Envelopes already delivered, so one published to several of its channels arrives once. */
  readonly delivered: WeakSet<Envelope>;
  /** The agent's own definitions of the events it emits (its tools' included), by name. */
  readonly emitDefs: ReadonlyMap<string, AgentNetworkEventDef<string, S.Constraint>>;
};

/**
 * Whether the agent gets events of this name, on the channels it is subscribed to: the runtime's own
 * only when it says so.
 */
export const hears = ({ listensTo }: AttachedAgent, name: string): boolean =>
  listensTo.includes(name) || (listensTo.length === 0 && !isReservedEventName(name));

/**
 * Forks `effect` into the agents' scope, running with the context of `startAgents`. The fork may
 * happen in an uninterruptible region (see `OfferToMailbox`); the forked fiber is interruptible.
 */
export function forkForAgent(
  agent: AttachedAgent,
  effect: Effect.Effect<unknown>,
): Effect.Effect<void> {
  return effect.pipe(
    // Replaced, not merged: nothing of the publisher's context reaches the agent.
    Effect.updateContext((_publisher: Context.Context<never>) => agent.context),
    Effect.forkIn(agent.scope),
    Effect.asVoid,
  );
}
