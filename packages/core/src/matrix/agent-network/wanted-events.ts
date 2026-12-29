import type { Schema as S } from 'effect';
import { isEventDefinition } from '../context/context-fold.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';

/** Which events somebody wants: by their definitions, or by the names of those that have none. */
export type WantedEvents = {
  readonly events?: ReadonlyArray<AgentNetworkEventDef<string, S.Constraint>>;
  readonly names?: ReadonlyArray<string>;
};

export function assertNames(names: unknown, where: string): asserts names is readonly string[] {
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) {
    throw new Error(`${where}: names must be an array of event names, or pass the events`);
  }
}

/** The names of the events that are wanted; `undefined` when nobody said. `where`: for errors. */
export function wantedNames(
  { events, names }: WantedEvents,
  where: string,
): readonly string[] | undefined {
  if (names !== undefined) assertNames(names, where);
  if (events === undefined) return names;
  if (names !== undefined) throw new Error(`${where}: pass events or names, not both`);
  if (!Array.isArray(events) || !events.every(isEventDefinition)) {
    throw new Error(
      `${where}: events must be an array of events (AgentNetworkEvent.of). For names there is \`names\``,
    );
  }
  return events.map((event) => event.name);
}
