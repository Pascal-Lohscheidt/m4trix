import { expect, vi } from 'vitest';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import { type ChildStartedPayload, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import type { RunHandle } from '../agent-network/run-options.js';
import type { BusyPolicy } from '../agent-network/when-busy.js';
import { applyChatEvent } from '../chat/apply-chat-event.js';
import {
  type StoredChatEvent,
  type Unbound,
  withoutSubAgents,
} from '../chat/chat-history.spec-helper.js';
import type { ChatMessage, ChatToolPart } from '../chat/chat-message.js';
import { chatMessages } from '../chat/chat-messages.js';
import { Conversation } from '../chat/conversation.js';
import { IN_FULL } from './open-chat.spec-helper.js';

const chat = { contextId: 'chat' };

/** Looks often: a random chat waits many times. */
export const soon = <T>(check: () => T | Promise<T>): Promise<T> =>
  vi.waitFor(check, { interval: 2 });

/**
 * A chat with a started network, and a page that follows all of it, whoever begins its runs: the
 * user, or a task that is over.
 */
export async function wholeChat(network: AgentNetwork) {
  const app = await network.start();
  // What the store has from an app before this one. Nobody adds to it yet.
  const stored = await app.history(chat).context();
  const events = [...stored.events] as StoredChatEvent[];
  let live = chatMessages(await app.fold(Conversation, chat), IN_FULL);
  const following = (async () => {
    for await (const event of app.events(chat, { children: true })) {
      events.push(event);
      live = applyChatEvent(live, event);
    }
  })();
  /** Those of the chat itself. */
  const own = () => events.filter(({ meta }) => meta.contextId === 'chat');

  return {
    app,
    send: (event: Unbound, whenBusy: BusyPolicy = 'steer'): Promise<RunHandle> =>
      app.start(event, { ...chat, whenBusy }),
    /** The payloads of these events of the chat so far. */
    of: <P>({
      name,
    }: {
      readonly name: string;
      readonly make: (payload: never) => { payload: P };
    }): P[] => own().flatMap((event) => (event.name === name ? [event.payload as P] : [])),
    /** The tasks in the background that were begun so far. */
    begun: (): ChildStartedPayload[] =>
      own()
        .filter(({ name }) => name === RunLifecycleEvent.childStarted)
        .map(({ payload }) => payload as ChildStartedPayload)
        .filter(({ detached }) => detached),
    /** What the page shows: followed live. */
    live: () => live,
    /** The same, once it is what the page shows that is loaded now. */
    async page(): Promise<ReadonlyArray<ChatMessage>> {
      await soon(async () => {
        const loaded = chatMessages(await app.fold(Conversation, chat), IN_FULL);
        expect(loaded).toEqual(withoutSubAgents(live));
      });
      return live;
    },
    /** The calls of a tool on the page, in their order. */
    calls: (toolName: string): ChatToolPart[] =>
      live
        .flatMap(({ parts }) => [...parts])
        .filter((part): part is ChatToolPart => part.type === 'tool-call')
        .filter((part) => part.toolName === toolName),
    /** Resolves once no run goes on, in the chat or behind it, and none waits. */
    quiet: () =>
      soon(async () => {
        expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
        expect(network.getRunRegistry().size()).toBe(0);
      }),
    /** Resolves once no run goes on in the chat itself, whoever works for it in the background. */
    idle: () =>
      soon(async () => {
        const runs = network.getRunRegistry().all();
        expect([...runs].filter(({ meta }) => meta.contextId === 'chat')).toEqual([]);
        expect(await network.getRunPlaces().inspect()).toMatchObject({ inLine: 0 });
      }),
    async close(): Promise<void> {
      await app.stop();
      await following;
    },
  };
}

export type WholeChat = Awaited<ReturnType<typeof wholeChat>>;

/** Opens chats and closes them after each test. */
export function wholeChats(afterEach: (fn: () => Promise<void>) => void) {
  const open: WholeChat[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((one) => one.close()));
  });
  return async (network: AgentNetwork): Promise<WholeChat> => {
    const one = await wholeChat(network);
    open.push(one);
    return one;
  };
}
