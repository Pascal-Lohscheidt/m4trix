import { type OpenInbox, takesOnly, wantsOnly } from '../inbox.js';
import { triggerOf } from './child-ended.js';
import type { Envelope } from './envelope.js';
import { ConversationBusyError } from './run-errors.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/**
 * What the logic of an agent was told, and the log does not say: what waited in its inbox when it
 * asked, that nobody answered in time, that a conversation was busy. What it did next came of that.
 * So when its process is gone and the logic runs again, it is told the same again, for as long as
 * something that it did after that is stored.
 *
 * For that it is noted before the next thing that the agent does is stored, or begins.
 */
export type ToldNote = {
  /** What its inbox has said, in the order of the calls: for each way in which it was asked. */
  readonly inbox?: readonly InboxAnswers[];
  /** The correlations of what it asked and got no answer to in time. */
  readonly timedOut?: readonly string[];
  /** The runs that did not begin, as their conversations were busy. */
  readonly refused?: readonly RefusedRun[];
};

type InboxCall = 'take' | 'has' | 'peek';
/** The ids of the events; for `has` whether there were any. */
type InboxAnswer = boolean | readonly string[];
type InboxAnswers = {
  readonly call: InboxCall;
  /** The names of the events that it asked for; any without it. */
  readonly only?: readonly string[];
  /** `times`: so often one after the other, when it was more than once. */
  readonly said: ReadonlyArray<{ readonly is: InboxAnswer; readonly times?: number }>;
};

/** What a run was to begin with, and who began it. */
type Beginning = {
  readonly event: string;
  readonly toolCallId?: string;
  readonly contextId: string;
};
type RefusedRun = Beginning & {
  /** The run that was in the way. */
  readonly runId: string;
  readonly message: string;
};

/** What the processes before this one have noted of an invocation. */
export type EarlierTold = {
  /** In the order in which they were written. */
  readonly notes: readonly ToldNote[];
  /**
   * The events that it had taken from its inbox, by their ids. Nobody else is given them, until it is
   * over without having taken them again.
   */
  readonly held: Map<string, HeldEvent>;
};
export type HeldEvent = {
  readonly envelope: Envelope;
  readonly channels: StoredEvent['channels'];
};

/** The ids of the events that an invocation had taken. */
export const takenIn = (notes: readonly ToldNote[]): readonly string[] =>
  notes.flatMap(({ inbox = [] }) =>
    inbox.flatMap(({ call, said }) =>
      call === 'take' ? said.flatMap(({ is }) => is as readonly string[]) : [],
    ),
  );

/** What the logic of one invocation is told. */
export type Told = {
  /** `inbox` as the logic is to see it. */
  readonly inbox: (inbox: OpenInbox<Envelope>, isOver: () => boolean) => OpenInbox<Envelope>;
  /** That an `ask` has timed out. */
  readonly timedOut: (correlationId: string) => void;
  /** Whether it had, in a process before this one. */
  readonly hasTimedOut: (correlationId: string) => boolean;
  /** What came of beginning a run, if that is `error`. */
  readonly refused: (beginning: Beginning, error: unknown) => void;
  /** Why a run did not begin, in a process before this one: once for each time. */
  readonly refusalOf: (beginning: Beginning) => ConversationBusyError | undefined;
  /**
   * To be called before the agent does something that is stored, or begins: notes what it was told
   * until now. Resolves when that is stored; `undefined` when there is nothing to wait for.
   */
  readonly keep: () => Promise<void> | undefined;
  /** The events that were held for it, and that it has not taken. */
  readonly leave: () => readonly HeldEvent[];
};

type Only = ReadonlyArray<{ readonly name: string }> | undefined;
type Counted = { readonly is: InboxAnswer; times: number };

export function createTold(own: {
  readonly earlier: EarlierTold | undefined;
  /** Whether the event is lost with the process. */
  readonly isTransient: (eventName: string) => boolean;
  /** Called with the id of each event that was held and is taken now. */
  readonly onTaken: (eventId: string) => void;
  /** Notes it as the `n`-th of the invocation. Resolves when it is stored, or never will be. */
  readonly write: (note: ToldNote, n: number) => Promise<void>;
}): Told {
  const { earlier, isTransient, onTaken, write } = own;
  const { notes = [], held = new Map<string, HeldEvent>() } = earlier ?? {};

  const lineOf = (call: InboxCall, only: readonly string[] | undefined): string =>
    JSON.stringify([call, only]);
  /**
   * What the inbox has said, for each way of asking by itself: a function of `ctx.once` that had
   * looked into it as well does not run again.
   */
  const lines = new Map<string, Counted[]>();
  const timeouts = new Set<string>();
  const refusals: RefusedRun[] = [];
  for (const { inbox = [], timedOut = [], refused = [] } of notes) {
    for (const { call, only, said } of inbox) {
      const line = lines.get(lineOf(call, only)) ?? [];
      lines.set(lineOf(call, only), line);
      for (const { is, times = 1 } of said) line.push({ is, times });
    }
    for (const id of timedOut) timeouts.add(id);
    refusals.push(...refused);
  }
  /** What it was told at the same call before, the first one that it has not come to again. */
  const recall = <A extends InboxAnswer>(call: InboxCall, only: Only): A | undefined => {
    const line = lines.get(lineOf(call, namesOf(only)));
    const [next] = line ?? [];
    if (!next) return undefined;
    next.times--;
    if (next.times === 0) line?.shift();
    return next.is as A;
  };

  /* ─── What is new ─── */

  type Asked = Omit<InboxAnswers, 'said'> & { readonly said: Counted[] };
  let asked = new Map<string, Asked>();
  let timedOut: string[] = [];
  let refused: RefusedRun[] = [];
  const say = (call: InboxCall, only: Only, is: InboxAnswer): void => {
    const names = namesOf(only);
    const line = lineOf(call, names);
    const said = asked.get(line)?.said ?? [];
    asked.set(line, { call, ...(names && { only: names }), said });
    const last = said[said.length - 1];
    if (last && JSON.stringify(last.is) === JSON.stringify(is)) last.times++;
    else said.push({ is, times: 1 });
  };
  const noteOf = (): ToldNote => ({
    ...(asked.size > 0 && {
      inbox: [...asked.values()].map(({ said, ...how }) => ({
        ...how,
        said: said.map(({ is, times }) => ({ is, ...(times > 1 && { times }) })),
      })),
    }),
    ...(timedOut.length > 0 && { timedOut }),
    ...(refused.length > 0 && { refused }),
  });
  let written = notes.length;
  let writing: Promise<void> | undefined;

  /* ─── The inbox ─── */

  const heldOnes = (): Envelope[] => [...held.values()].map(({ envelope }) => triggerOf(envelope));
  const takeHeld = (id: string): Envelope[] => {
    const event = held.get(id);
    if (!event) return [];
    held.delete(id);
    onTaken(id);
    return [triggerOf(event.envelope)];
  };
  /** Those that another process can find: a transient event is as if it had never come. */
  const idsOf = (events: readonly Envelope[]): string[] =>
    events.filter(({ name }) => !isTransient(name)).map(({ meta }) => meta.eventId as string);

  return {
    inbox: (inbox, isOver) => ({
      peek: (only) => {
        if (isOver()) return [];
        const there = [...heldOnes().filter(wantsOnly(only)), ...inbox.peek(only)];
        const ids = recall<readonly string[]>('peek', only);
        if (ids) return there.filter(({ meta }) => ids.includes(meta.eventId as string));
        say('peek', only, idsOf(there));
        return there;
      },
      has: (only) => {
        if (isOver()) return false;
        const known = recall<boolean>('has', only);
        if (known !== undefined) return known;
        const there = [...heldOnes(), ...inbox.peek(only)].filter(takesOnly(only));
        say('has', only, idsOf(there).length > 0);
        return there.length > 0;
      },
      take: (only?: Only) => {
        if (isOver()) return [];
        const ids = recall<readonly string[]>('take', only);
        if (ids) return ids.flatMap(takeHeld);
        const taken = [
          ...idsOf(heldOnes().filter(takesOnly(only))).flatMap(takeHeld),
          ...inbox.take(only as []),
        ];
        say('take', only, idsOf(taken));
        return taken as never[];
      },
    }),
    timedOut: (correlationId) => {
      timedOut.push(correlationId);
    },
    hasTimedOut: (correlationId) => timeouts.has(correlationId),
    refused: (beginning, error) => {
      if (!(error instanceof ConversationBusyError)) return;
      refused.push({ ...beginning, runId: error.runId, message: error.message });
    },
    refusalOf: ({ event, toolCallId, contextId }) => {
      const index = refusals.findIndex(
        (it) => it.event === event && it.toolCallId === toolCallId && it.contextId === contextId,
      );
      const [found] = index < 0 ? [] : refusals.splice(index, 1);
      if (!found) return undefined;
      const error = new ConversationBusyError(contextId, found.runId);
      error.message = found.message;
      return error;
    },
    keep: () => {
      if (asked.size === 0 && timedOut.length === 0 && refused.length === 0) return writing;
      const note = write(noteOf(), written++).finally(() => {
        if (writing === note) writing = undefined;
      });
      writing = note;
      asked = new Map();
      timedOut = [];
      refused = [];
      return note;
    },
    leave: () => {
      const left = [...held.values()];
      held.clear();
      return left;
    },
  };
}

const namesOf = (only: Only): string[] | undefined => only?.map(({ name }) => name);
