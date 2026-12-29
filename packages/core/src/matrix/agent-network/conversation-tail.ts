import { letGoOfTimer } from '../duration.js';
import type { NetworkLogger } from '../logger.js';
import {
  type ConversationLog,
  type LogPage,
  type LogPlace,
  persistently,
  readAfter,
  readEnd,
  tick,
} from './conversation-reads.js';
import { isText } from './given-ids.js';
import { storeKeyOf } from './history.js';
import { PositionNotFoundError } from './run-errors.js';
import type { Conversation } from './run-registry.js';
import type { AgentNetworkStore, AgentNetworkStoreKey } from './stores/agent-network-store.js';

/**
 * The end of a conversation that other processes write to, too. Nobody tells this process of what
 * they add, so it looks every now and then, for all in this process who follow the conversation, while
 * one of them waits for something. Those that are at the same place in it share what is read there.
 */
export type ConversationTail = {
  /**
   * Reads on from a place. What somebody else has just found there is not read again. Rejects with
   * `PositionNotFoundError` when the store does not know the place (any more).
   */
  readonly read: (from: LogPlace) => Promise<LogPage>;
  /** Where the conversation ends, or did a moment ago. */
  readonly end: () => Promise<LogPlace>;
  /**
   * Asks something about the conversation for all who follow it: who asks the same gets the answer to
   * the last time, unless that was asked for before `since` (epoch milliseconds).
   */
  readonly ask: <A>(what: string, since: number, question: () => Promise<A>) => Promise<A>;
  /** From now on its follower waits for something, until it is to `pause`. */
  readonly resume: () => void;
  readonly pause: () => void;
  /** Its follower has left. */
  readonly stop: () => void;
};

export type TailFollower = {
  /** Where it has read to; `undefined`: it does not know yet, or does not need to be told of more. */
  readonly place: () => { readonly at: LogPlace } | undefined;
  /**
   * Called each time after somebody has looked, while it waits. `asOf` is when that was (see `tick`)
   * if there is something to read at its place, or that is gone; `undefined` if nothing is new.
   */
  readonly onLook: (asOf: number | undefined) => void;
  /** Its app is stopped: then it holds up no process that wants to exit. */
  readonly isStopped: () => boolean;
};

/** The conversations that somebody in this process follows. */
export type ConversationTails = {
  readonly open: (conversation: Conversation, follower: TailFollower) => ConversationTail;
  /** For tests: how many conversations are followed. */
  readonly size: () => number;
};

type TailsOptions = {
  readonly store: AgentNetworkStore;
  /** How long nobody looks after somebody has. */
  readonly everyMs: number;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
};

/** How many conversations the store is asked about in one question. */
const ENDS_AT_ONCE = 1_000;

/** Of how many questions about a conversation the last answer is kept, such as how its runs ended. */
const ANSWERS_KEPT = 100;

/** Whether a conversation has something new for who is at a place in it. */
type IsNewSince = (place: LogPlace) => boolean;

/**
 * Asks the store where conversations end, once for all of them that ask in the same moment. Resolves
 * with `undefined` when it does not say so. `undefined` for a store that has no answer to that (see
 * `AgentNetworkStore.readEnds`).
 */
function createEnds({
  store,
  logger,
}: Pick<TailsOptions, 'store' | 'logger'>):
  | ((key: AgentNetworkStoreKey, isWanted: () => boolean) => Promise<IsNewSince | undefined>)
  | undefined {
  type Question = {
    readonly keys: AgentNetworkStoreKey[];
    /** Whether those who ask still want to know. */
    readonly wanted: Array<() => boolean>;
    readonly ends: Promise<ReadonlyArray<LogPlace | null> | undefined>;
  };
  const readEnds = store.readEnds?.bind(store);
  if (!readEnds) return undefined;
  let next: Question | undefined;
  let hasFailed = false;

  const ask = async ({ keys, wanted }: Pick<Question, 'keys' | 'wanted'>) => {
    const isWantedByAny = (): boolean => wanted.some((isWanted) => isWanted());
    try {
      // Nobody asks again for those who have left: the process may be about to exit.
      const ends = await persistently(async () => (isWantedByAny() ? readEnds(keys) : undefined));
      hasFailed = false;
      return ends;
    } catch (error) {
      if (!isWantedByAny()) return undefined;
      if (!hasFailed) {
        logger.error(
          '[m4trix] could not ask the store what is new in the conversations that are followed, ' +
            'trying again:',
          error,
        );
      }
      hasFailed = true;
      return undefined;
    }
  };
  return async (key, isWanted) => {
    if (!next || next.keys.length === ENDS_AT_ONCE) {
      const [keys, wanted]: [AgentNetworkStoreKey[], Question['wanted']] = [[], []];
      const allHaveAsked = new Promise<void>((resolve) => setTimeout(resolve));
      const ends = allHaveAsked.then(() => {
        if (next?.keys === keys) next = undefined;
        return ask({ keys, wanted });
      });
      next = { keys, wanted, ends };
    }
    const { keys, wanted, ends } = next;
    wanted.push(isWanted);
    const index = keys.push(key) - 1;
    const all = await ends;
    // A store of somebody else may say `null` for nothing.
    return all && ((place) => place !== (all[index] ?? undefined));
  };
}

/** One tail, for all of its followers. */
type SharedTail = ReturnType<typeof createSharedTail>;

export function createConversationTails(options: TailsOptions): ConversationTails {
  const askForEnd = createEnds(options);
  const tails = new Map<string, SharedTail>();
  return {
    open: (conversation, follower) => {
      const key = storeKeyOf(conversation);
      const id = JSON.stringify([key.namespace, key.contextId]);
      // A database refuses what is no text, and with it all that was asked in the same question.
      const isAskable = isText(key.namespace) && isText(key.contextId);
      const askEnd =
        isAskable && askForEnd ? (isWanted: () => boolean) => askForEnd(key, isWanted) : undefined;
      const tail = tails.get(id) ?? createSharedTail({ ...options, askEnd }, conversation);
      tails.set(id, tail);
      return tail.open(follower, () => {
        if (tails.get(id) === tail) tails.delete(id);
      });
    },
    size: () => tails.size,
  };
}

function createSharedTail(
  {
    store,
    everyMs,
    logger,
    askEnd,
  }: TailsOptions & {
    /** Whether there is something new, asked together with what others ask at the same time. */
    readonly askEnd: ((isWanted: () => boolean) => Promise<IsNewSince | undefined>) | undefined;
  },
  conversation: Conversation,
) {
  const hasEmptied = new AbortController();
  const log: ConversationLog = { store, conversation, signal: hasEmptied.signal };
  type Following = TailFollower & { isWaiting: boolean };
  const followers = new Set<Following>();
  /** The last read that found something, and when it did. */
  let news:
    | { readonly from: LogPlace; readonly page: LogPage; readonly foundAt: number }
    | undefined;
  const reads = new Map<LogPlace, Promise<LogPage>>();
  const asked = new Map<string, { readonly at: number; readonly answer: Promise<unknown> }>();
  /** All tails look at the same time when that takes one question. */
  const nextLook = (): number =>
    askEnd ? (Math.floor(Date.now() / everyMs) + 1) * everyMs : Date.now() + everyMs;
  // Whoever comes has just read it.
  let nextAt = nextLook();
  let isLooking = false;
  let hasFailed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The process may exit before it. */
  let isLetGo = false;

  const readOn = async (from: LogPlace): Promise<LogPage> => {
    const page = await readAfter(log, from);
    if (page.events.length > 0) news = { from, page, foundAt: Date.now() };
    return page;
  };
  /** Not for long: a conversation that was deleted may begin again. */
  const lastNews = () => (news && Date.now() - news.foundAt < everyMs ? news : undefined);
  const read: ConversationTail['read'] = (from) => {
    const last = lastNews();
    if (last && last.from === from) return Promise.resolve(last.page);
    const known = reads.get(from);
    if (known) return known;
    const page = readOn(from).finally(() => reads.delete(from));
    reads.set(from, page);
    return page;
  };

  const ask: ConversationTail['ask'] = <A>(
    what: string,
    since: number,
    question: () => Promise<A>,
  ): Promise<A> => {
    const last = asked.get(what);
    if (last && last.at >= since) return last.answer as Promise<A>;
    const answer = question();
    const entry = { at: Date.now(), answer };
    asked.delete(what);
    asked.set(what, entry);
    const [oldest] = asked.keys();
    if (asked.size > ANSWERS_KEPT) asked.delete(oldest as string);
    answer.catch(() => {
      if (asked.get(what) === entry) asked.delete(what);
    });
    return answer;
  };

  const end: ConversationTail['end'] = () => {
    const page = lastNews()?.page;
    if (page?.isAll) return Promise.resolve(page.to);
    return ask('end', Date.now() - everyMs, () => readEnd(log));
  };

  /** Reads on at `place`. When that was, if there is something new, or it is gone. */
  const readNews = async (place: LogPlace): Promise<number | undefined> => {
    try {
      const { events, asOf } = await read(place);
      return events.length > 0 ? asOf : undefined;
    } catch (error) {
      if (error instanceof PositionNotFoundError) return tick();
      throw error;
    }
  };

  const look = async (): Promise<void> => {
    timer = undefined;
    isLooking = true;
    const waiting = [...followers].flatMap(({ isWaiting, place }) => (isWaiting && place()) || []);
    let places = [...new Set(waiting.map(({ at }) => at))];
    const found = new Map<LogPlace, number | undefined>();
    // Without an answer nobody is told of anything: it is asked again with the next look.
    if (askEnd && places.length > 0) {
      const isNewSince = await askEnd(() => followers.size > 0);
      places = places.filter(isNewSince ?? (() => false));
    }
    try {
      await Promise.all(
        places.map(async (at) => {
          found.set(at, await readNews(at));
        }),
      );
      hasFailed = false;
    } catch (error) {
      // Who has left does not wait for the answer.
      if (!hasFailed && followers.size > 0) {
        const which = JSON.stringify(conversation.contextId);
        logger.error(
          `[m4trix] could not ask the store what is new in conversation ${which}, trying again:`,
          error,
        );
      }
      hasFailed = true;
    }
    isLooking = false;
    nextAt = nextLook();
    for (const { isWaiting, place, onLook } of [...followers]) {
      const at = place();
      if (isWaiting) onLook(at && found.get(at.at));
    }
    lookLater();
  };

  const stopLooking = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  /** Sets the timer for the next look, or none when nobody waits for one. */
  const lookLater = (): void => {
    stopLooking();
    const waiting = [...followers].filter(({ isWaiting }) => isWaiting);
    if (waiting.length === 0 || isLooking) return;
    // Not later when the clock was put back.
    timer = setTimeout(look, Math.min(everyMs, Math.max(0, nextAt - Date.now())));
    isLetGo = waiting.every(({ isStopped }) => isStopped());
    if (isLetGo) letGoOfTimer(timer);
  };

  return {
    open: (follower: TailFollower, onNobody: () => void): ConversationTail => {
      const following: Following = { ...follower, isWaiting: false };
      followers.add(following);
      // Often with each event, and by many: what others have set up stays.
      const resume = (): void => {
        if (!followers.has(following)) return;
        following.isWaiting = true;
        if (timer === undefined || isLetGo) lookLater();
      };
      const pause = (): void => {
        if (!following.isWaiting) return;
        following.isWaiting = false;
        if (![...followers].some(({ isWaiting }) => isWaiting)) stopLooking();
      };
      return {
        read,
        ask,
        end,
        resume,
        pause,
        stop: () => {
          pause();
          followers.delete(following);
          if (followers.size > 0) return;
          hasEmptied.abort();
          onNobody();
        },
      };
    },
  };
}
