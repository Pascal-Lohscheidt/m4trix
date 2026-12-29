import { mergeUsage, type RunUsage } from '../usage.js';
import { isReport } from './child-ended.js';
import type { AgentErrorPayload } from './run-lifecycle.js';
import {
  isReservedEventName,
  RunLifecycleEvent,
  type RunRecoveredPayload,
} from './run-lifecycle.js';
import { type EventRequest, type ReplyNote, replyNoteOf, requestOf } from './run-messages.js';
import { type EarlierNotes, invocationKey, readNotes } from './run-notes.js';
import { laterSpent, type Spent } from './spent.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import type { RunMessage } from './stores/run-ledger.js';
import type { EarlierTold } from './told.js';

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
  /**
   * The answers from outside that were said to be taken, and are still to be stored: the id of each
   * by the `ask` that has it.
   */
  readonly promised: ReadonlyMap<string, string>;
  /** Which attempt it is for an agent that is given the event now. */
  readonly attemptAt: (eventId: string) => number;
  /** What the logic of the agent was told when it handled the event. */
  readonly toldTo: (agentId: string, eventId: string) => EarlierTold | undefined;
  /** The agents that had something to do with it. */
  readonly agentIds: ReadonlySet<string>;
  /**
   * What its own agents and tools have reported, as far as they were done, or the run was handed over
   * while they were at work.
   */
  readonly usage: RunUsage | undefined;
  /** What is noted of what the agent has reported while it handled the event. */
  readonly spentOn: (agentId: string, eventId: string) => Spent | undefined;
  /** How many events count against `maxEvents`. */
  readonly durableEvents: number;
  /** See `RunRecord.isForReports`. */
  readonly isForReports: boolean;
};

/** Whether it came from outside of the run: neither an agent nor the runtime said it there. */
export const isFromOutside = (event: StoredEvent): boolean =>
  isReport(event) || (event.meta.agentId === undefined && !isReservedEventName(event.name));

export function readEarlierWork(run: {
  /** That of its record. */
  readonly epoch: number;
  readonly log: readonly StoredEvent[];
  readonly notes: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
  /** What others have sent to it, and none of its processes is done with. */
  readonly sent?: ReadonlyArray<Pick<RunMessage, 'id' | 'body'>>;
}): EarlierWork {
  const { epoch, log, sent = [] } = run;
  const notes = readNotes(run.notes);
  const handled = new Set<string>();
  const agentIds = new Set<string>();
  /** By `invocationKey`: each note has all that was reported until then, so the last one counts. */
  const spent = new Map<string, Spent>();
  const addSpent = (it: Spent): void => {
    const key = invocationKey(it.agentId, it.eventId);
    spent.set(key, laterSpent(spent.get(key), it));
  };
  notes.spent.forEach(addSpent);
  for (const { agentId, eventId, took = [], usage } of notes.handled) {
    agentIds.add(agentId);
    for (const id of [eventId, ...took]) handled.add(invocationKey(agentId, id));
    if (usage) addSpent({ agentId, eventId, usage });
  }
  let usage: RunUsage | undefined;
  for (const { usage: own } of spent.values()) usage = mergeUsage(usage, own);
  const told = new Map(
    [...notes.told].map(([key, notes]): [string, EarlierTold] => [key, { notes, held: new Map() }]),
  );
  const storedIn = new Map<string, number>();
  let attempt = 1;
  let durableEvents = 0;
  for (const { name, meta, payload } of log) {
    if (name === RunLifecycleEvent.recovered) attempt = (payload as RunRecoveredPayload).attempt;
    if (meta.eventId !== undefined) storedIn.set(meta.eventId, attempt);
    if (meta.agentId !== undefined) agentIds.add(meta.agentId);
    if (!isReservedEventName(name)) durableEvents++;
    // Told, so noted as well, unless the store did not take that.
    if (name === RunLifecycleEvent.agentError && meta.causationId !== undefined) {
      handled.add(invocationKey((payload as AgentErrorPayload).agentId, meta.causationId));
    }
  }
  const promised = new Map<string, string>();
  for (const { id, body } of sent) {
    const note = run.notes.find((note) => note.id === replyNoteOf(id));
    const { correlationId } = (requestOf(body) as Partial<EventRequest> | undefined)?.meta ?? {};
    if ((note?.value as ReplyNote | undefined)?.isTaken !== true || storedIn.has(id)) continue;
    if (correlationId !== undefined) promised.set(correlationId, id);
  }
  return {
    attempt: epoch,
    log,
    notes,
    promised,
    isHandled: (agentId, eventId) => handled.has(invocationKey(agentId, eventId)),
    attemptAt: (eventId) => epoch - (storedIn.get(eventId) ?? epoch) + 1,
    spentOn: (agentId, eventId) => spent.get(invocationKey(agentId, eventId)),
    toldTo: (agentId, eventId) => told.get(invocationKey(agentId, eventId)),
    agentIds,
    usage,
    durableEvents,
    isForReports:
      log[0] !== undefined && isReport(log[0]) && log.filter(isFromOutside).every(isReport),
  };
}
