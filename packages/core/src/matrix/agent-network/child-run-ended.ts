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
    limit: S.Literals(['depth', 'events', 'runs', 'tokens', 'cost']),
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
      'interrupted',
    ]),
  }),
]);

/** The schema of `ChildRunResult`: which event it was, and for an agent all of it. */
const Result = S.Struct({
  name: S.String,
  meta: S.Struct({
    ...EventMetaSchema.fields,
    runId: S.optional(S.String),
    contextId: S.optional(S.String),
    eventId: S.String,
  }),
  payload: S.optional(S.Unknown),
});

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
 * Only the agent it is handed to has the `payload` of `result`. The event as it is stored and
 * streamed, and as a history or a fold reads it, says which event the answer was
 * (`result.meta.eventId`), and leaves what is in it where it was published.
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
    /** It was a detached run: a run of its own, begun in this conversation, not in this run. */
    detached: S.optional(S.Literal(true)),
    /** Of a detached run: the tool call that began it. */
    toolCallId: S.optional(S.String),
    status: S.Literals(['completed', 'failed', 'cancelled']),
    usage: S.optional(S.Struct({ ...totals, byModel: S.Record(S.String, S.Struct(totals)) })),
    error: S.optional(RunError),
    result: S.optional(Result),
  }),
);
