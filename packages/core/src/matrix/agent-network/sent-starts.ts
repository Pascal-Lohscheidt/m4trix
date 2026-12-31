import { Effect, Result } from 'effect';
import type { AgentNetwork } from './agent-network.js';
import { ChannelName, type ConfiguredChannel } from './channel.js';
import { recallAnswer } from './child-answer.js';
import { namesOf, reportingTo } from './detached-runs.js';
import type { Envelope } from './envelope.js';
import type { BeginRun, PlaneInternals, RunSettings } from './plane-internals.js';
import { listenForAnswer } from './run-answers.js';
import { settingsIn } from './run-data.js';
import { ConversationDeletedError } from './run-errors.js';
import { requestOf, type StartRequest } from './run-messages.js';
import type { RunRegistry } from './run-registry.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import type { RunMessage } from './stores/run-ledger.js';

/**
 * Events that steer (`whenBusy: 'steer'`), sent to the process of the run that goes on in their
 * conversation.
 *
 * Such an event waits in both processes, and each does with it what it does with one of its own: a
 * run there takes it, or it has its turn and begins one. Both ask the ledger first, for the same run
 * id, so one of them gets it, and the other one finds out who has it. That is why neither has to know
 * whether the other one is still there.
 */

/** `start` as it is sent. `undefined` for one with a secret in it: that stays in its process. */
export function startRequestOf(
  {
    event,
    isAwaited,
    ...start
  }: Omit<StartRequest, 'version' | 'kind' | 'event' | 'isAwaited'> & {
    readonly event: Envelope;
    readonly isAwaited: boolean;
  },
  { toSend }: Pick<PlaneInternals['payloads'], 'toSend'>,
): StartRequest | undefined {
  const payload = toSend(event);
  if (Result.isFailure(payload)) return undefined;
  const { name, meta } = event;
  return {
    version: 1,
    kind: 'start',
    event: { name, meta, payload: payload.success },
    ...start,
    ...(isAwaited && { isAwaited }),
  };
}

/** Has the events in line that other processes have sent to runs of a plane. */
export type SentStarts = {
  /** `start` was sent to the run `sentTo`. `done` is called once it is known who has the event. */
  readonly begin: (start: StartRequest, sentTo: string, done: () => void) => void;
  /**
   * Has `act` called once the event of the run `runId` is in line, when that was sent before and is
   * about to be. `false`: it is not.
   */
  readonly afterBegin: (runId: string, act: () => void) => boolean;
  /** The same for what was sent to a run that is over, and nobody has dealt with. */
  readonly beginLeft: (messages: readonly RunMessage[]) => void;
};

export function createSentStarts(own: {
  readonly network: AgentNetwork;
  readonly store: Pick<AgentNetworkStore, 'readRun'>;
  readonly registry: Pick<RunRegistry, 'find' | 'startedWith' | 'whereTo'>;
  readonly internals: () => PlaneInternals;
  /** `undefined` when the agents of the plane are stopped. */
  readonly beginRun: () => BeginRun | undefined;
  /** Has the agents of the plane not stop before `work` is done: a request may have its own. */
  readonly stayFor: (work: Promise<unknown>) => void;
  /** Publishes an event that is accepted. */
  readonly publish: (
    channels: readonly ConfiguredChannel[],
    accepted: Envelope,
  ) => Effect.Effect<boolean>;
  readonly logger: { readonly warn: (message: string, details?: Record<string, unknown>) => void };
}): SentStarts {
  const { network, store, registry, logger } = own;

  const warnOfUnread = ({ name, meta: { runId } }: StartRequest['event'], why: string): void =>
    logger.warn(
      `[m4trix] cannot read ${name}, which another process has sent: ${why}. It waits there for ` +
        'its turn',
      { event: name, runId },
    );

  /** What to publish, on which channels, and what the run has that it may begin. */
  const read = async (
    { event, channels, data, report }: StartRequest,
    internals: PlaneInternals,
  ): Promise<
    | (Pick<RunSettings, 'begun'> & {
        readonly event: Envelope;
        readonly channels: readonly ChannelName[];
        readonly publish: Effect.Effect<boolean>;
      })
    | undefined
  > => {
    const { principalId } = data;
    if (report) {
      const principal = principalId === undefined ? undefined : { id: principalId };
      const { channels, begun } = reportingTo(report, principal, { network, internals });
      // Without it is better than not at all.
      await recallAnswer(store, event).catch(() => {});
      const publish = internals.publishFromRun(channels, event, () => {});
      return { event, channels: namesOf(channels), publish, begun };
    }
    const accepted = internals.payloads.acceptWire(event);
    if (Result.isFailure(accepted)) {
      warnOfUnread(event, accepted.failure.message);
      return undefined;
    }
    const known = channels.flatMap((name) => network.getChannels().get(ChannelName(name)) ?? []);
    return {
      event: accepted.success,
      channels: namesOf(known),
      publish: own.publish(known, accepted.success),
    };
  };

  const begin = async (
    request: StartRequest,
    sentTo: string,
    decided: () => void,
  ): Promise<void> => {
    const { event, data, idempotencyKey, isAwaited } = request;
    const { principalId, until = [] } = data;
    const { runId, contextId } = event.meta;
    const internals = own.internals();
    // It waits here already. Or this process has sent it itself.
    if (registry.find(runId, principalId)) return;
    const known = internals.runInfo(runId);
    // It was left to whoever has this message, and that is this process after all.
    const isLeft = known?.earlier?.runId === runId && internals.forgetUnbegun(runId);
    if (registry.whereTo(runId) || (known && !isLeft)) return decided();
    // It was sent twice, to both processes. The ledger tells the other one, once it has a run.
    const isSentTwice =
      idempotencyKey !== undefined && registry.startedWith(idempotencyKey, principalId);
    if (isSentTwice) return decided();
    const start = await read(request, internals);
    if (!start) return decided();
    const beginRun = own.beginRun();
    if (!beginRun) return;
    const { publish, channels, begun } = start;
    const assertWanted = async (): Promise<void> => {
      const run = { runId: sentTo, contextId, principalId };
      // If the store does not say, it will when the run is to begin.
      const isThere = await internals.isStored(run).catch(() => true);
      if (!isThere) throw new ConversationDeletedError(contextId);
    };
    const beginning = beginRun(start.event, channels, publish, {
      ...settingsIn(data),
      ...{ kept: data.kept, isFromElsewhere: true },
      whenBusy: 'steer',
      copy: { decided, assertWanted },
      ...(until.length > 0 && { until: new Set(until) }),
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      ...(begun && { begun }),
    });
    // What becomes of it, who has sent it finds out by itself. A plane that stops begins nothing.
    void Effect.runPromiseExit(beginning);
    const steerer = registry.find(runId, principalId)?.run.steerer;
    if (isAwaited && steerer) listenForAnswer(steerer, new Set(until), () => true);
  };

  /** One after the other: they came in the order in which they were sent. */
  let last: Promise<void> = Promise.resolve();
  /** The ids of the runs whose events are not in line yet, one for each. */
  const next: string[] = [];
  const beginNext: SentStarts['begin'] = (...sent) => {
    const [{ event }, , decided] = sent;
    const { runId } = event.meta;
    next.push(runId);
    last = last
      .then(() => begin(...sent))
      // It is of another version. The others are not held up by that.
      .catch((error) => {
        warnOfUnread(event, String(error));
        decided();
      })
      .finally(() => next.splice(next.indexOf(runId), 1));
    own.stayFor(last);
  };
  return {
    begin: beginNext,
    afterBegin: (runId, act) => {
      if (!next.includes(runId)) return false;
      last = last.then(act);
      return true;
    },
    beginLeft: (messages) => {
      const requests = messages.map(({ run, body }) => ({ run, request: requestOf(body) }));
      requests.forEach(({ run, request }, index) => {
        if (request?.kind !== 'start') return;
        const { runId } = request.event.meta;
        const isCancelled = requests
          .slice(index + 1)
          .some(({ request: later }) => later?.kind === 'cancel' && later.runId === runId);
        if (!isCancelled) beginNext(request, run.runId, () => {});
      });
    },
  };
}
