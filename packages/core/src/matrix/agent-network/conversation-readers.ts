import type { Conversation } from './run-registry.js';

/**
 * Who reads which conversations of a network right now, or one of the runs in them, on all of its
 * planes. A run that waits for its turn has no use for a reader before that. When it has its turn,
 * it only begins if somebody is there, or was a moment ago.
 */
export type ConversationReaders = {
  /** Counts one more; call what it returns when it is gone. */
  readonly open: (conversation: Conversation) => () => void;
  /** To be called for somebody who is there just now, and may come back. */
  readonly watch: (conversation: Conversation) => {
    /** Whether nobody has read the conversation for `millis`, since `watch` was called last. */
    readonly isUnreadFor: (millis: number) => boolean;
    readonly stop: () => void;
  };
  /** For tests: how many conversations somebody reads or watches. */
  readonly size: () => number;
};

/**
 * How many milliseconds a timer can be early, by the clock. A run that nobody reads any more is ended
 * by a timer. The next one, which had the same reader, must not begin because of that.
 */
const TIMER_SLACK = 1;

type Entry = { readers: number; watchers: number; unreadSince: number };

export function createConversationReaders(): ConversationReaders {
  const entries = new Map<string, Entry>();
  /** Counts one more of `what`, until what it returns is called. */
  const add = (
    { contextId, principalId }: Conversation,
    what: 'readers' | 'watchers',
  ): { readonly entry: Entry; readonly leave: () => void } => {
    const key = JSON.stringify([contextId, principalId]);
    const entry = entries.get(key) ?? { readers: 0, watchers: 0, unreadSince: 0 };
    entries.set(key, entry);
    entry[what]++;
    entry.unreadSince = Date.now();
    let hasLeft = false;
    const leave = (): void => {
      if (hasLeft) return;
      hasLeft = true;
      entry[what]--;
      if (what === 'readers') entry.unreadSince = Date.now();
      if (entry.readers + entry.watchers === 0) entries.delete(key);
    };
    return { entry, leave };
  };
  return {
    open: (conversation) => add(conversation, 'readers').leave,
    watch: (conversation) => {
      const { entry, leave } = add(conversation, 'watchers');
      return {
        isUnreadFor: (millis) =>
          entry.readers === 0 && Date.now() - entry.unreadSince >= millis - TIMER_SLACK,
        stop: leave,
      };
    },
    size: () => entries.size,
  };
}
