import type { LogPlace } from './conversation-reads.js';
import type { ConversationTail, ConversationTails } from './conversation-tail.js';
import { PositionNotFoundError } from './run-errors.js';
import type { Conversation } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/** Looks at what is added to a conversation, whichever process does that. */
export type ConversationWatch = {
  /** Resolves once it does: what is added after that is not missed. Rejects when the store fails. */
  readonly begin: () => Promise<void>;
  readonly stop: () => void;
};

/**
 * Watches a conversation for who has sent something to a run of another process: that tells nobody
 * what it does with it, but the store has it then. When the conversation is deleted, there is nothing
 * more to see until it `begin`s again.
 */
export function watchConversation(
  tails: ConversationTails,
  conversation: Conversation,
  onEvent: (event: StoredEvent) => void,
): ConversationWatch {
  let place: { readonly at: LogPlace } | undefined;
  let beginning: Promise<void> | undefined;

  const readOn = async (): Promise<void> => {
    try {
      while (place) {
        const { events, isAll, to } = await tail.read(place.at);
        // It may have been stopped meanwhile.
        if (!place) return;
        place = { at: to };
        for (const event of events) onEvent(event);
        if (isAll) return;
      }
    } catch (error) {
      // Any other failure is told by the tail, and it looks again.
      if (error instanceof PositionNotFoundError) forget();
    }
  };
  const tail: ConversationTail = tails.open(conversation, {
    place: () => place,
    onLook: (asOf) => {
      if (asOf !== undefined) void readOn();
    },
    // Whoever is in line for a stopped app leaves that.
    isStopped: () => false,
  });
  const forget = (): void => {
    place = undefined;
    beginning = undefined;
    tail.pause();
  };
  return {
    begin: () => {
      beginning ??= tail.end().then(
        (at) => {
          place = { at };
          tail.resume();
        },
        (error) => {
          beginning = undefined;
          throw error;
        },
      );
      return beginning;
    },
    stop: () => {
      forget();
      tail.stop();
    },
  };
}
