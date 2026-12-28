import type { Schema as S } from 'effect';
import type { EventEnvelope } from './agent-builder.js';
import type { AgentNetworkEventDef } from './agent-network/agent-network-event.js';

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
 * conversation with `whenBusy: 'steer'`. What it does not take, it gets as its next event.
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
   *
   * Leave what others `ask` this agent where it is. The answer to a question is what the agent emits
   * while it handles that as its event, so nothing would answer one it takes.
   */
  take(): TEvent[];
  take<const E extends Takeable<NameOf<TEvent>>>(only: ReadonlyArray<E>): EventEnvelope<E>[];
  /** Whether `take` would give something now. It takes nothing. */
  has(only?: ReadonlyArray<Takeable<NameOf<TEvent>>>): boolean;
};

/** @internal An inbox as the runtime makes it: agents of this package may look into it. */
export type OpenInbox<TEvent> = AgentInbox<TEvent> & {
  /** What `take` would give now. It stays where it is. */
  peek(only?: ReadonlyArray<{ readonly name: string }>): TEvent[];
};

/** Which names `only` lets through: all without it. */
export const wantsOnly = (
  only: ReadonlyArray<{ readonly name: string }> | undefined,
): ((name: string) => boolean) => {
  const names = only && new Set(only.map(({ name }) => name));
  return (name) => !names || names.has(name);
};

/** Takes from the list `waiting`, for an agent outside a network. */
export const inboxFrom = <TEvent>(waiting: TEvent[]): OpenInbox<TEvent> => {
  const isIn = (only: ReadonlyArray<{ readonly name: string }> | undefined) => {
    const wants = wantsOnly(only);
    return (event: TEvent): boolean => wants((event as { readonly name: string }).name);
  };
  const take = (only?: ReadonlyArray<Takeable>): TEvent[] => {
    const isWanted = isIn(only);
    const taken = waiting.filter(isWanted);
    waiting.splice(0, waiting.length, ...waiting.filter((event) => !isWanted(event)));
    return taken;
  };
  return {
    take: take as AgentInbox<TEvent>['take'],
    has: (only) => waiting.some(isIn(only)),
    peek: (only) => waiting.filter(isIn(only)),
  };
};
