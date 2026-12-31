import { Deferred, Effect, Exit } from 'effect';
import type { NetworkLogger } from '../logger.js';
import type { Principal } from '../principal.js';
import type { TracedToolCall } from '../tracing/network-tracer.js';
import type { AgentNetwork } from './agent-network.js';
import { type ChannelName, ConfiguredChannel } from './channel.js';
import { endedPayload } from './child-ended.js';
import type { Beginner, BegunRun, Link } from './child-runs.js';
import type { Step } from './earlier-steps.js';
import type { Envelope, RunMeta } from './envelope.js';
import { goesOnElsewhere } from './handover.js';
import { storeKeyOf } from './history.js';
import type { BeginRun, PlaneInternals } from './plane-internals.js';
import { ConversationDeletedError } from './run-errors.js';
import { type ChildStartedPayload, RunLifecycleEvent, type RunOutcome } from './run-lifecycle.js';
import type { CheckedRun } from './run-starter.js';
import { createNames } from './step-names.js';
import type { KeptClaims } from './stored-principal.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';

/**
 * Detached runs (`ctx.start(event, { detached: true })`): each is a run of its own, that nobody waits
 * for. What is left between it and the run it was begun in is where its end is reported to: the
 * conversation of that.
 *
 * The report is an event that steers (see `steering.ts`): it goes to the run that goes on there, once
 * an agent that listens to it has time or takes it, and begins a run when there is none.
 */

/** What leads back from a detached run to where it was begun. Plain data, so a record can keep it. */
export type DetachedOrigin = {
  /** The run it was begun in, and the conversation of that. */
  readonly runId: string;
  readonly contextId: string;
  /** The agent that began it, and the call of its tool, if one of those did. */
  readonly agentId: string;
  readonly tool?: { readonly name: string; readonly toolCallId: string };
  /** The `eventId` of the event there that says so. */
  readonly startedId: string;
  /** The depth of the event that the agent was handling. */
  readonly depth: number;
  /** For an agent that came with a tool: where those listen, and where they publish. */
  readonly tasks: readonly ChannelName[];
  readonly publishesTo: readonly ChannelName[];
};

export const namesOf = (channels: readonly ConfiguredChannel[] = []): ChannelName[] =>
  channels.map(({ name }) => name);

/** What ties a detached run to the one it is begun in: that says so before it is over. */
export function detachedLinkOf(
  { attached: { agentId }, parent: { meta: within, run: parent }, emitMeta }: Beginner,
  { meta, event, to }: CheckedRun,
  by: TracedToolCall | undefined,
  publishesTo: readonly ConfiguredChannel[],
): Link {
  const { agentId: _agent, ...parentMeta } = emitMeta;
  const tool = by && { name: by.name, toolCallId: by.toolCallId };
  // Made of what it is about: whoever says it after a crash says the same.
  const startedId = `started:${meta.runId}`;
  const origin: DetachedOrigin = {
    ...within,
    agentId,
    ...(tool && { tool }),
    startedId,
    depth: parentMeta.depth - 1,
    tasks: namesOf(parent.begunAs?.tasks),
    publishesTo: namesOf(parent.begunAs?.publishesTo),
  };
  const introduced = Deferred.makeUnsafe<void>();
  let isSaid = false;
  return {
    begun: {
      publishesTo,
      tasks: to,
      introduced: Deferred.await(introduced),
      isSaid: () => isSaid,
      isOfLost: () => goesOnElsewhere(parent),
      trace: { detachedFrom: { ...within, agentId, ...(tool && { tool }) } },
      origin,
    },
    started: {
      name: RunLifecycleEvent.childStarted,
      meta: { ...parentMeta, ...(tool && { toolCallId: tool.toolCallId }), eventId: startedId },
      payload: describe(meta, event.name, origin),
    },
    // As it does for an invocation, its end waits for that, if not for ever.
    hold: () => void parent.invocations.add(introduced),
    introduced: () => {
      // The store takes nothing for a run that another process has, or is to have.
      isSaid = !parent.isCut && !parent.isHandedOver;
      parent.invocations.delete(introduced);
      Deferred.doneUnsafe(introduced, Exit.void);
    },
    onCarriedOut: () => {},
  };
}

/** Stores have a key in an index, and what fits into one is limited. */
const LONGEST_KEY = 600;

/**
 * Names the detached runs that an agent begins while it handles the event `eventId`: the same ones
 * whenever it does that again, in whatever order. No other run is a part of the run it was begun in,
 * so the ledger only finds it by its key when its process was gone before that run could say that
 * there is one. There is none for a tool call with a very long id: a run like that may be begun twice
 * then. So may one whose event has another payload each time.
 */
export function createDetachedKeys(
  agentId: string,
  eventId: string,
): (step: Step) => string | undefined {
  const nameOf = createNames();
  return ({ name, toolCallId, payload }) => {
    const line = JSON.stringify([eventId, agentId, toolCallId ?? null, name]);
    return line.length > LONGEST_KEY ? undefined : nameOf(`child:${line}`, payload);
  };
}

const describe = (
  { runId, contextId }: RunMeta,
  event: string,
  { agentId, tool }: DetachedOrigin,
): ChildStartedPayload => ({
  runId,
  contextId,
  event,
  agentId,
  detached: true,
  ...(tool && { toolCallId: tool.toolCallId }),
});

/**
 * Whether the run that a detached one was begun in has said so, or is over and never will. Always,
 * but for a process that has died, or was silent for too long, right in between: the detached run may
 * be over before the agent that began it has come to that again.
 */
export async function isIntroduced(
  store: Pick<AgentNetworkStore, 'readRun' | 'runs'>,
  { runId, contextId, startedId }: DetachedOrigin,
  principalId: string | undefined,
): Promise<boolean> {
  const key = storeKeyOf({ contextId, ...(principalId !== undefined && { principalId }) });
  const events = await store.readRun(key, runId);
  if (events.some(({ meta }) => meta.eventId === startedId)) return true;
  return (await store.runs?.get(key, runId))?.open !== true;
}

/** A detached run that is over. */
export type EndedRun = {
  readonly meta: RunMeta;
  /** The name of the event it began with. */
  readonly event: string;
  readonly principal: Principal | undefined;
  /** What is stored of it besides its id. */
  readonly kept: KeptClaims | undefined;
  readonly outcome: RunOutcome;
  readonly answer: Envelope | undefined;
  /** The run it was begun in may still have to say that there is this one: see `isIntroduced`. */
  readonly mayBeUnknown: boolean;
};

/** What the report of a detached run is published on, and what the run is a part of that it begins. */
export function reportingTo(
  origin: DetachedOrigin,
  principal: Principal | undefined,
  own: { readonly network: AgentNetwork; readonly internals: PlaneInternals },
): { readonly channels: readonly ConfiguredChannel[]; readonly begun: BegunRun } {
  const known = own.network.getChannels();
  const named = (names: readonly ChannelName[]): ConfiguredChannel[] =>
    names.map((name) => known.get(name) ?? new ConfiguredChannel(name));
  const tasks = named(origin.tasks);
  return {
    channels: [...known.values(), ...tasks],
    begun: {
      publishesTo: named(origin.publishesTo),
      tasks,
      introduced: Effect.void,
      trace: {},
      reportTo: origin,
      assertWanted: async () => {
        const { runId, contextId } = origin;
        const begunIn = { runId, contextId, principalId: principal?.id };
        // If the store does not say, it will when it is to keep the report.
        const isThere = await own.internals.isStored(begunIn).catch(() => true);
        if (!isThere) throw new ConversationDeletedError(contextId);
      },
    },
  };
}

/**
 * Tells the conversation a detached run was begun in that it is over, when an agent listens to that.
 * Succeeds with `told` once one has it, or nobody wants it; with `untold` when none ever will have it
 * from this process; with `left` when another process may still tell it, if that is not gone before.
 */
export function reportEnd(
  own: {
    readonly network: AgentNetwork;
    readonly internals: PlaneInternals;
    readonly begin: BeginRun;
  },
  origin: DetachedOrigin,
  ended: EndedRun,
): Effect.Effect<'told' | 'left' | 'untold'> {
  const { internals, begin } = own;
  const { meta, principal, kept, outcome, answer } = ended;
  if (!internals.isListenedTo(RunLifecycleEvent.childEnded, origin.tasks)) {
    return Effect.succeed('told');
  }
  const { channels, begun } = reportingTo(origin, principal, own);
  const about = describe(meta, ended.event, origin);
  // Made of what it is about, so that there is one report, whoever tells it.
  const id = `ended:${meta.runId}`;
  const report: Envelope = {
    name: RunLifecycleEvent.childEnded,
    meta: {
      runId: crypto.randomUUID(),
      contextId: origin.contextId,
      ...(principal && { principalId: principal.id }),
      eventId: id,
      causationId: origin.startedId,
      // An agent that begins the next run whenever one is over gets no deeper.
      depth: origin.depth,
    },
    payload: endedPayload(about, outcome, answer, internals.payloads),
  };
  return begin(
    report,
    namesOf(channels),
    internals.publishFromRun(channels, report, () => {}),
    {
      ...(principal && { principal, kept }),
      ...{ whenBusy: 'steer', isIdMade: true, idempotencyKey: id, begun },
    },
  ).pipe(
    Effect.orDie,
    Effect.map((isBegun) => {
      const { runId } = report.meta;
      const run = internals.runInfo(runId);
      if (isDeleted(run?.outcome)) return 'told';
      if (run?.earlier?.runId === runId) return 'left';
      return isBegun ? 'told' : 'untold';
    }),
  );
}

/** For a run whose conversation was deleted: nobody misses anything there. */
export const isDeleted = (outcome: RunOutcome | undefined): boolean =>
  outcome?.status === 'cancelled' && outcome.payload.reason === 'deleted';

/** Says that nobody will tell the end of a run where it was begun. */
export function warnOfUntold(
  logger: Pick<Required<NetworkLogger>, 'warn'>,
  meta: RunMeta,
  { status }: RunOutcome,
  { contextId: begunIn }: DetachedOrigin,
  why = 'the network has stopped, or the store has failed',
): void {
  logger.warn(
    `[m4trix] no agent was told that the detached run ${meta.runId} is over (${status}): ${why}`,
    { ...meta, begunIn },
  );
}
