import type { Schema as S } from 'effect';
import type { EventEnvelope } from './agent-builder.js';
import {
  type AgentNetworkEventDef,
  type EventMeta,
  isQuestion,
} from './agent-network/agent-network-event.js';

type Takeable<TName extends string = string> = AgentNetworkEventDef<TName, S.Constraint>;
type NameOf<TEvent> = TEvent extends { readonly name: infer N extends string } ? N : never;

/**
 * The events that wait for an agent while it is at work (`ctx.inbox`). For one that works in steps,
 * such as a loop that calls a model: it can read a message between two of them.
 *
 * ```ts
 * .logic(async ({ triggerEvent, inbox, emit, signal }) => {
 *   const messages = [triggerEvent.payload.text];
 *   for (;;) {
 *     const text = await askModel(messages, signal);
 *     // Nothing came while the model was at work: this is the answer.
 *     if (!inbox.has([Message])) return emit(Answer.make({ text }));
 *     emit(Step.make({ text }));
 *     messages.push(text, ...inbox.take([Message]).map(({ payload }) => payload.text));
 *   }
 * });
 * ```
 *
 * What waits are the events of the run that came since the agent began, and what is sent into the
 * conversation with `whenBusy: 'steer'`. What it does not take, it gets as its next event. So it
 * does with what others `ask` it: that is never in here, as the answer to a question is what the
 * agent emits while it handles that.
 *
 * When the logic runs again after a crash, the inbox says the same as before, call by call, and then
 * what is there now.
 */
export type AgentInbox<TEvent> = {
  /**
   * Takes what waits, in the order it came: all of it, or the events of the definitions in `only`.
   * The list is empty when nothing waits, and once the run is over or cancelled. It does not wait
   * for an event to come.
   *
   * The agent has handled what it takes: it does not get that again. An event that steers is stored
   * where it is taken, in order with what the agent emits, and `ctx.history` has it from then on.
   * When the run ends before that, a new run starts with it.
   */
  take(): TEvent[];
  take<const E extends Takeable<NameOf<TEvent>>>(only: ReadonlyArray<E>): EventEnvelope<E>[];
  /** Whether `take` would give something now. It takes nothing. */
  has(only?: ReadonlyArray<Takeable<NameOf<TEvent>>>): boolean;
};

/** @internal An inbox as the runtime makes it: agents of this package may look into it. */
export type OpenInbox<TEvent> = AgentInbox<TEvent> & {
  /** All that waits, with the questions that `take` leaves. It stays where it is. */
  peek(only?: ReadonlyArray<{ readonly name: string }>): TEvent[];
};

type Names = ReadonlyArray<{ readonly name: string }> | undefined;
/** Whether an agent wants an event that waits. */
export type Wants = (event: {
  readonly name: string;
  readonly meta?: Pick<EventMeta, 'eventId' | 'correlationId'>;
}) => boolean;

/** Those of the definitions in `only`: all without it. */
export const wantsOnly = (only: Names): Wants => {
  const names = only && new Set(only.map(({ name }) => name));
  return ({ name }) => !names || names.has(name);
};

/** The same, without what others ask the agent: nothing would answer that here. */
export const takesOnly = (only: Names): Wants => {
  const wants = wantsOnly(only);
  return (event) => wants(event) && !isQuestion(event.meta ?? {});
};

/** Takes from the list `waiting`, for an agent outside a network. */
export const inboxFrom = <TEvent>(waiting: TEvent[]): OpenInbox<TEvent> => {
  const those = (wants: Wants) => wants as (event: TEvent) => boolean;
  const take = (only?: ReadonlyArray<Takeable>): TEvent[] => {
    const isTaken = those(takesOnly(only));
    const taken = waiting.filter(isTaken);
    waiting.splice(0, waiting.length, ...waiting.filter((event) => !isTaken(event)));
    return taken;
  };
  return {
    take: take as AgentInbox<TEvent>['take'],
    has: (only) => waiting.some(those(takesOnly(only))),
    peek: (only) => waiting.filter(those(wantsOnly(only))),
  };
};
