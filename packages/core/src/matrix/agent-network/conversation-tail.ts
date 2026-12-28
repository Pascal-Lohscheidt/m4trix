import { letGoOfTimer } from '../duration.js';
import type { NetworkLogger } from '../logger.js';
import {
  type ConversationLog,
  type LogPage,
  type LogPlace,
  readAfter,
  readEnd,
} from './conversation-reads.js';
import { storeKeyOf } from './history.js';
import { PositionNotFoundError } from './run-errors.js';
import type { Conversation } from './run-registry.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';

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
   * Called each time after somebody has looked, while it waits. `isNew`: there is something to read at
   * its place, or that is gone.
   */
  readonly onLook: (isNew: boolean) => void;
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

/** One tail, for all of its followers. */
type SharedTail = ReturnType<typeof createSharedTail>;

export function createConversationTails(options: TailsOptions): ConversationTails {
  const tails = new Map<string, SharedTail>();
  return {
    open: (conversation, follower) => {
      const { namespace, contextId } = storeKeyOf(conversation);
      const id = JSON.stringify([namespace, contextId]);
      const tail = tails.get(id) ?? createSharedTail(options, conversation);
      tails.set(id, tail);
      return tail.open(follower, () => {
        if (tails.get(id) === tail) tails.delete(id);
      });
    },
    size: () => tails.size,
  };
}

function createSharedTail({ store, everyMs, logger }: TailsOptions, conversation: Conversation) {
  const log: ConversationLog = { store, conversation };
  type Following = TailFollower & { isWaiting: boolean };
  const followers = new Set<Following>();
  /** The last read that found something. */
  let news: { readonly from: LogPlace; readonly page: LogPage } | undefined;
  const reads = new Map<LogPlace, Promise<LogPage>>();
  const asked = new Map<string, { readonly at: number; readonly answer: Promise<unknown> }>();
  // Whoever comes has just read it.
  let nextAt = Date.now() + everyMs;
  let isLooking = false;
  let hasFailed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The process may exit before it. */
  let isLetGo = false;

  const readOn = async (from: LogPlace): Promise<LogPage> => {
    const page = await readAfter(log, from);
    if (page.events.length > 0) news = { from, page };
    return page;
  };
  const read: ConversationTail['read'] = (from) => {
    // Not for long: a conversation that was deleted may begin again.
    if (news && news.from === from && Date.now() - news.page.at < everyMs) {
      return Promise.resolve(news.page);
    }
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
    asked.set(what, entry);
    answer.catch(() => {
      if (asked.get(what) === entry) asked.delete(what);
    });
    return answer;
  };

  /** Reads on at `place`. `true`: there is something new, or it is gone. */
  const isNewAt = async (place: LogPlace): Promise<boolean> => {
    try {
      return (await read(place)).events.length > 0;
    } catch (error) {
      if (error instanceof PositionNotFoundError) return true;
      throw error;
    }
  };

  const look = async (): Promise<void> => {
    timer = undefined;
    isLooking = true;
    const places = [...followers].flatMap(({ isWaiting, place }) => (isWaiting && place()) || []);
    const found = new Map<LogPlace, boolean>();
    try {
      await Promise.all(
        [...new Set(places.map(({ at }) => at))].map(async (at) => {
          found.set(at, await isNewAt(at));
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
    nextAt = Date.now() + everyMs;
    for (const { isWaiting, place, onLook } of [...followers]) {
      const at = place();
      if (isWaiting) onLook(at !== undefined && found.get(at.at) === true);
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
    timer = setTimeout(look, Math.max(0, nextAt - Date.now()));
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
        end: () => ask('end', Date.now() - everyMs, () => readEnd(log)),
        resume,
        pause,
        stop: () => {
          pause();
          followers.delete(following);
          if (followers.size === 0) onNobody();
        },
      };
    },
  };
}
