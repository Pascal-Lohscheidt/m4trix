import { mergeUsage, type RunUsage } from '../usage.js';
import { isReport } from './child-ended.js';
import {
  isReservedEventName,
  type RunRecoveredPayload,
  RunLifecycleEvent,
} from './run-lifecycle.js';
import type { AgentErrorPayload } from './run-lifecycle.js';
import { type EarlierNotes, readNotes } from './run-notes.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/**
 * What the processes before this one have done of a run, as its events and its notes say. An
 * invocation is known by its agent and the event that it handles.
 */
export type EarlierWork = {
  /** Which process has the run now: 1 for the one that it began in. */
  readonly attempt: number;
  /** Its events, in their order. */
  readonly log: readonly StoredEvent[];
  readonly notes: EarlierNotes;
  /** Whether the agent is done with the event, by returning or by failing, or has taken it before. */
  readonly isHandled: (agentId: string, eventId: string) => boolean;
  /** Which attempt it is for an agent that is given the event now. */
  readonly attemptAt: (eventId: string) => number;
  /** The agents that had something to do with it. */
  readonly agentIds: ReadonlySet<string>;
  /** What its own agents and tools have reported, as far as they were done. */
  readonly usage: RunUsage | undefined;
  /** How many events count against `maxEvents`. */
  readonly durableEvents: number;
  /** See `RunRecord.isForReports`. */
  readonly isForReports: boolean;
};

/** Whether it came from outside of the run: neither an agent nor the runtime said it there. */
const isFromOutside = (event: StoredEvent): boolean =>
  isReport(event) || (event.meta.agent === undefined && !isReservedEventName(event.name));

const idOf = (agentId: string, eventId: string): string => JSON.stringify([agentId, eventId]);

export function readEarlierWork(run: {
  /** That of its record. */
  readonly epoch: number;
  readonly log: readonly StoredEvent[];
  readonly notes: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
}): EarlierWork {
  const { epoch, log } = run;
  const notes = readNotes(run.notes);
  const handled = new Set<string>();
  const agentIds = new Set<string>();
  let usage: RunUsage | undefined;
  for (const { agentId, eventId, took = [], usage: spent } of notes.handled) {
    agentIds.add(agentId);
    for (const id of [eventId, ...took]) handled.add(idOf(agentId, id));
    if (spent) usage = mergeUsage(usage, spent);
  }
  const storedIn = new Map<string, number>();
  let attempt = 1;
  let durableEvents = 0;
  for (const { name, meta, payload } of log) {
    if (name === RunLifecycleEvent.recovered) attempt = (payload as RunRecoveredPayload).attempt;
    if (meta.eventId !== undefined) storedIn.set(meta.eventId, attempt);
    if (meta.agent !== undefined) agentIds.add(meta.agent);
    if (!isReservedEventName(name)) durableEvents++;
    // Told, so noted as well, unless the store did not take that.
    if (name === RunLifecycleEvent.agentError && meta.causationId !== undefined) {
      handled.add(idOf((payload as AgentErrorPayload).agentId, meta.causationId));
    }
  }
  return {
    attempt: epoch,
    log,
    notes,
    isHandled: (agentId, eventId) => handled.has(idOf(agentId, eventId)),
    attemptAt: (eventId) => epoch - (storedIn.get(eventId) ?? epoch) + 1,
    agentIds,
    usage,
    durableEvents,
    isForReports:
      log[0] !== undefined && isReport(log[0]) && log.filter(isFromOutside).every(isReport),
  };
}
