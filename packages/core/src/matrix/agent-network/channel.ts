import type { Schema as S } from 'effect';
import type { ChannelName } from '../identifiers/channel-name.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import { isReservedEventName } from './run-lifecycle.js';

export { ChannelName } from '../identifiers/channel-name.js';

/* ─── Proxy ─── */

export type ProxyDirection = 'outbound' | 'inbound' | 'bidirectional';

export type ProxyDef = {
  readonly _tag: 'ProxyDef';
  readonly kind: string;
  readonly config: unknown;
  readonly direction: ProxyDirection;
};

/** The `proxy` of `AgentNetwork.setup`: what a channel declares with `channel.proxy(…)`. */
export type ChannelProxies = {
  /**
   * Clients may read the channel, over the server-sent events of `registerSSEStream`. A kind of
   * your own is declared with `defineProxyKind(kind).onChannel()`.
   */
  readonly sse: () => ProxyDef;
};

export const channelProxies: ChannelProxies = {
  sse: () => ({ _tag: 'ProxyDef', kind: 'sse', config: {}, direction: 'outbound' }),
};

/* ─── Channel Definitions ─── */

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/**
 * A channel configured via the builder pattern inside `AgentNetwork.setup()`.
 * Supports `.events()` and `.proxy()` chaining.
 */
export class ConfiguredChannel {
  readonly _tag = 'ConfiguredChannel' as const;
  readonly name: ChannelName;
  private _events: ReadonlyArray<EventDef> = [];
  private _proxies: ReadonlyArray<ProxyDef> = [];

  constructor(name: ChannelName) {
    this.name = name;
  }

  /**
   * Declares the events this channel carries. Publishing any other event to it is refused: an
   * agent's emit throws `EmitValidationError` (reason `channel`), an external publish resolves
   * `false`. Runtime `m4trix:*` events always pass. Without a declaration a channel carries
   * every event.
   */
  events(events: ReadonlyArray<EventDef>): this {
    this._events = [...events];
    return this;
  }

  proxy(...proxies: ProxyDef[]): this {
    this._proxies = [...this._proxies, ...proxies];
    return this;
  }

  getEvents(): ReadonlyArray<EventDef> {
    return this._events;
  }

  getProxies(): ReadonlyArray<ProxyDef> {
    return this._proxies;
  }
}

/**
 * @internal The channel on which the agent `agentId` alone listens: what tools give it to do that
 * bring it (`ToolDefinition.agents`). No name for a channel of the user has a colon.
 */
export const taskChannelOf = (agentId: string): ConfiguredChannel =>
  new ConfiguredChannel(`m4trix:tasks.${agentId}` as ChannelName);

/**
 * True when `channel` carries events named `name`: it declares no events, declares this one, or
 * `name` is a runtime `m4trix:*` event.
 */
export function channelAcceptsEvent(channel: ConfiguredChannel, name: string): boolean {
  const declared = channel.getEvents();
  return (
    declared.length === 0 || isReservedEventName(name) || declared.some((e) => e.name === name)
  );
}

export function channelHasProxy(channel: ConfiguredChannel, kind: string): boolean {
  return channel.getProxies().some((proxy) => proxy.kind === kind);
}
