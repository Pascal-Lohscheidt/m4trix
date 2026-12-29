import type { AfterCrash } from '../after-crash.js';
import type { NetworkLogger } from '../logger.js';
import {
  createEarlierEmits,
  createEarlierSteps,
  type EarlierStep,
  type EarlierSteps,
  type FoundStep,
  type Step,
} from './earlier-steps.js';
import type { EarlierWork } from './earlier-work.js';
import type { RunMeta } from './envelope.js';
import {
  type ChildStartedEnvelope,
  isReservedEventName,
  RunLifecycleEvent,
} from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/** A run that an agent began in a process that is gone. */
export type EarlierChild = {
  /** What the run it was begun in says of it. */
  readonly started: ChildStartedEnvelope;
  /**
   * The event it began with, as far as this process has read it; `undefined` for one that was still
   * in line for its conversation: there is no such run.
   */
  readonly start: { readonly eventId: string; readonly payload?: unknown } | undefined;
  /** By `ctx.run`, which waits for its answer. */
  readonly isAwaited: boolean;
};

/** That an agent did something else with an event than an earlier process has stored of it. */
export type Difference = {
  readonly did: 'emitted' | 'asked' | 'began a run with';
  /** The event. */
  readonly name: string;
  /** It counts beside what is stored. Otherwise the stored one counts in its place. */
  readonly isNew: boolean;
};

/** How a run was begun: awaited (`ctx.run`), or not (`ctx.start`), or on its own (`detached`). */
export type RunKind = 'run' | 'start' | 'detached';

/**
 * What an agent has done with an event in the processes before this one, while it handles that once
 * more. Its logic takes the same steps again, and here is which ones the log has already (see
 * `EarlierSteps`): those are not taken another time.
 */
export type EarlierInvocation = {
  /** Calls `publish` for an emit that is new. */
  readonly emit: (now: Step, publish: () => void) => void;
  /** The request that is stored of an `ask`; `undefined` for one that is new. */
  readonly asked: (now: Step) => FoundStep<StoredEvent> | undefined;
  /** The same for the run that was begun with an event. */
  readonly begun: (now: Step, kind: RunKind) => FoundStep<EarlierChild> | undefined;
  /** What it has done with other payloads than before, as far as `asked` and `begun` do not say so. */
  readonly differences: () => readonly Difference[];
  /** The correlations of all that it has asked. */
  readonly asks: readonly string[];
  /** The run that the call of a tool waited for. */
  readonly awaited: (toolCallId: string) => EarlierChild | undefined;
  /** The runs it waited for, and has not come to again. */
  readonly unclaimed: () => readonly EarlierChild[];
};

export function createEarlierInvocation(of: {
  readonly agentId: string;
  /** The event that it handles. */
  readonly eventId: string;
  readonly work: Pick<EarlierWork, 'log'>;
  /** All that were begun in the run. */
  readonly children: readonly EarlierChild[];
  /** With `continue`, only what tools do is found again: the logic itself goes on from where it was. */
  readonly afterCrash: AfterCrash;
}): EarlierInvocation {
  const { agentId, eventId, work, children, afterCrash } = of;
  const { log } = work;
  const isFound = ({ toolCallId }: Step): boolean =>
    afterCrash !== 'continue' || toolCallId !== undefined;

  const emits: Step[] = [];
  const requests: Array<EarlierStep<StoredEvent>> = [];
  const asks: string[] = [];
  for (const event of log) {
    const { name, meta, payload } = event;
    if (meta.agentId !== agentId || meta.causationId !== eventId || isReservedEventName(name)) {
      continue;
    }
    const step = { name, toolCallId: meta.toolCallId, payload };
    if (isAsk(event)) asks.push(event.meta.eventId);
    if (!isFound(step)) continue;
    if (isAsk(event)) requests.push({ ...step, it: event });
    else emits.push(step);
  }
  const { emit, others } = createEarlierEmits(emits);
  const asked = createEarlierSteps(requests, (line) =>
    areSideBySide(line, (request) => {
      const { eventId: id } = request.meta;
      return [
        log.indexOf(request),
        log.findIndex(({ meta }) => meta.correlationId === id && meta.eventId !== id),
      ];
    }),
  );

  const own = children.filter(
    ({ started: { meta, payload } }) => meta.causationId === eventId && payload.agentId === agentId,
  );
  const begunBy = (kind: RunKind): Array<EarlierStep<EarlierChild>> =>
    own
      .filter((child) => kindOf(child) === kind)
      .map((child) => {
        const { meta, payload } = child.started;
        return {
          name: payload.event,
          toolCallId: meta.toolCallId,
          payload: child.start?.payload,
          it: child,
        };
      })
      .filter(isFound);
  const placeOf = (name: string, { started }: EarlierChild): number =>
    log.findIndex(
      (event) => event.name === name && (event.payload as RunMeta).runId === started.payload.runId,
    );
  const begun: Record<RunKind, EarlierSteps<EarlierChild>> = {
    run: createEarlierSteps(begunBy('run'), (line) =>
      areSideBySide(line, (child) => [
        placeOf(RunLifecycleEvent.childStarted, child),
        placeOf(RunLifecycleEvent.childEnded, child),
      ]),
    ),
    start: createEarlierSteps(begunBy('start')),
    detached: createEarlierSteps(begunBy('detached')),
  };
  const isClaimed = new Set<EarlierChild>();
  const differences = (): Difference[] => [
    ...others().map((name) => ({ did: 'emitted', name, isNew: false }) as const),
    ...asked.doubtful().map((name) => ({ did: 'asked', name, isNew: true }) as const),
    ...Object.values(begun)
      .flatMap((steps) => steps.doubtful())
      .map((name) => ({ did: 'began a run with', name, isNew: true }) as const),
  ];

  return {
    emit,
    differences,
    asked: asked.find,
    begun: (now, kind) => {
      const found = begun[kind].find(now);
      if (found) isClaimed.add(found.it);
      return found;
    },
    asks,
    awaited: (toolCallId) =>
      own.find(({ started, isAwaited }) => isAwaited && started.meta.toolCallId === toolCallId),
    unclaimed: () => own.filter((child) => child.isAwaited && !isClaimed.has(child)),
  };
}

const kindOf = ({ started, isAwaited }: EarlierChild): RunKind =>
  started.payload.detached === true ? 'detached' : isAwaited ? 'run' : 'start';

/**
 * Whether one of `steps` began before the one ahead of it was over. `placesOf`: where the log says that
 * it began, and that it was over; -1 for what it does not say.
 */
function areSideBySide<T>(
  steps: readonly T[],
  placesOf: (step: T) => readonly [begin: number, end: number],
): boolean {
  let isOverAt = -1;
  return steps.some((step) => {
    const [begin, end] = placesOf(step);
    const isBeside = begin >= 0 && begin < isOverAt;
    isOverAt = end < 0 ? Number.POSITIVE_INFINITY : end;
    return isBeside;
  });
}

/** Whether the event is the request of an `ask`: that has a correlation of its own, which is its id. */
export const isAsk = (
  event: StoredEvent,
): event is StoredEvent & { meta: { eventId: string; correlationId: string } } =>
  event.meta.agentId !== undefined &&
  event.meta.eventId !== undefined &&
  event.meta.correlationId === event.meta.eventId;

/** Logs each `Difference` of an invocation, once for each event. */
export function createDifferenceLog(own: {
  readonly agentId: string;
  readonly runId: string;
  readonly logger: Pick<Required<NetworkLogger>, 'warn'>;
}): (difference: Difference) => void {
  const { agentId, runId, logger } = own;
  const told = new Set<string>();
  return ({ did, name, isNew }) => {
    if (told.has(name)) return;
    told.add(name);
    logger.warn(
      `[m4trix] agent "${agentId}" ${did} "${name}" once more after a crash, with another payload ` +
        `than before. ${isNew ? 'It is new, beside the one that is stored' : 'The stored one counts'}. ` +
        'Put what comes out differently each time, such as a model call, the time or a random id, in ' +
        'ctx.once(key, fn): then it is the same',
      { event: name, agentId, runId },
    );
  };
}
