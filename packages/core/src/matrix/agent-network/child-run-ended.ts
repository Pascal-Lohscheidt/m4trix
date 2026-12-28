import { Schema as S } from 'effect';
import { defineEvent, EventMetaSchema } from './agent-network-event.js';
import { RunLifecycleEvent } from './run-lifecycle.js';

const totals = {
  inputTokens: S.Number,
  outputTokens: S.Number,
  totalTokens: S.Number,
  cacheReadTokens: S.Number,
  cacheWriteTokens: S.Number,
  costUsd: S.Number,
};

const described = { name: S.String, message: S.String };

/** The schema of `SerializedRunError`. */
const RunError = S.Union([
  S.Struct({
    ...described,
    kind: S.Literal('limit-exceeded'),
    limit: S.Literals(['depth', 'events', 'tokens', 'cost']),
    max: S.Number,
  }),
  S.Struct({ ...described, kind: S.Literal('invalid-emit'), event: S.String }),
  S.Struct({
    ...described,
    kind: S.Literals([
      'agent-error',
      'idle-timeout',
      'max-duration',
      'store-error',
      'run-unavailable',
      'stream-error',
    ]),
  }),
]);

/**
 * A run begun with `ctx.start` is over: an agent that listens to it is told, in the run it was
 * started in (of a run begun with `ctx.run`, who called it is told). `result` is the event the run
 * was started `until`, in its JSON form:
 *
 * ```ts
 * Agent.of('collector')
 *   .listensTo([ChildRunEnded])
 *   .emits([Shipped])
 *   .logic(async ({ triggerEvent, emit }) => {
 *     const { status, event, result, error } = triggerEvent.payload;
 *     if (event !== 'build') return;
 *     if (status !== 'completed') throw new Error(`The build failed: ${error?.message}`);
 *     emit(Shipped.make({ image: BuildDone.decode(result).payload.image }));
 *   });
 * ```
 *
 * It is the runtime's event (`m4trix:child.ended`): no agent can emit it. An agent without
 * `.listensTo(...)`, which gets every other event, does not get it.
 */
export const ChildRunEnded = defineEvent(
  RunLifecycleEvent.childEnded,
  S.Struct({
    runId: S.String,
    contextId: S.String,
    /** Name of the event the run was begun with. */
    event: S.String,
    /** Name of the agent that began it. */
    agent: S.String,
    status: S.Literals(['completed', 'failed', 'cancelled']),
    usage: S.optional(S.Struct({ ...totals, byModel: S.Record(S.String, S.Struct(totals)) })),
    error: S.optional(RunError),
    result: S.optional(S.Struct({ name: S.String, meta: EventMetaSchema, payload: S.Unknown })),
  }),
);
