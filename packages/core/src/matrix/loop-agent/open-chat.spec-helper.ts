import type { Schema as S } from 'effect';
import { expect, vi } from 'vitest';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import { storeKeyOf } from '../agent-network/history.js';
import type { RunOutcome } from '../agent-network/run-lifecycle.js';
import type { RunHandle } from '../agent-network/run-options.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import type { BusyPolicy } from '../agent-network/when-busy.js';
import { applyChatEvent } from '../chat/apply-chat-event.js';
import {
  conversationOf,
  type StoredChatEvent,
  type Unbound,
  withoutSubAgents,
} from '../chat/chat-history.spec-helper.js';
import type { ChatMessage, ChatToolPart } from '../chat/chat-message.js';
import { chatMessages } from '../chat/chat-messages.js';
import {
  Conversation,
  type ConversationState,
  type StoredToolCall,
  toolCallsOf,
} from '../chat/conversation.js';
import { AssistantStep } from '../chat/events.js';
import type { DependencyLayerDef, LayerInstancesFromDeps } from '../dependency-layer.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';

type AnyLayer = DependencyLayerDef<string, unknown, S.Constraint>;

export type ChatRun = {
  readonly runId: string;
  readonly outcome: RunOutcome;
  /** All events of the run, the deltas too, in order. */
  readonly events: ReadonlyArray<StoredChatEvent>;
  /** Those of the runs begun in it. */
  readonly inChildren: ReadonlyArray<StoredChatEvent>;
  /** The payloads of the events of this definition. */
  of<P>(event: { readonly name: string; readonly make: (payload: never) => { payload: P } }): P[];
};

type SendOptions = {
  readonly runId?: string;
  readonly contextId?: string;
  readonly principalId?: string;
  readonly maxDuration?: number;
  readonly whenBusy?: BusyPolicy;
};

/** How many runs were started with a store, in whichever network: each has an id of its own. */
const runsWith = new WeakMap<AgentNetworkStore, number>();

/**
 * For `chatMessages`: the errors and files of tools as the app itself gets them, whose events are
 * followed here.
 */
export const IN_FULL = {
  errorMessage: ({ message }: { readonly message: string }) => message,
  toolFiles: true,
};

/** A chat with a started network. */
export async function openChat<TDeps extends AnyLayer = never>(
  network: AgentNetwork<TDeps>,
  layers?: LayerInstancesFromDeps<TDeps>,
) {
  const app = await network.start({ layers } as never);
  /** By chat, with those of the runs begun in it. */
  const followed = new Map<string, StoredChatEvent[]>();
  /** The runs, by id. Several messages may be in one. */
  const followedRuns = new Map<string, Promise<ChatRun>>();

  const eventsOf = (contextId: string) =>
    (followed.get(contextId) ?? []).filter(({ meta }) => meta.contextId === contextId);
  /** The calls of the model in the order it made them. */
  const madeCalls = (contextId: string): StoredToolCall[] =>
    eventsOf(contextId).flatMap(({ name, payload }) =>
      name === AssistantStep.name
        ? toolCallsOf((payload as { message: ModelAssistantMessage }).message)
        : [],
    );

  const follow = async (run: RunHandle, contextId: string): Promise<ChatRun> => {
    const { runId } = run;
    const all: StoredChatEvent[] = [];
    const inChat = followed.get(contextId) ?? [];
    followed.set(contextId, inChat);
    for await (const received of run.events({ children: true })) {
      all.push(received);
      inChat.push(received);
    }
    const own = all.filter(({ meta }) => meta.runId === runId);
    return {
      runId,
      outcome: await run.outcome(),
      events: own,
      inChildren: all.filter(({ meta }) => meta.runId !== runId),
      of: ({ name }) => own.filter((e) => e.name === name).map(({ payload }) => payload) as never,
    };
  };

  /**
   * Starts a run with the event, or steers one with `whenBusy: 'steer'`. `ended` resolves with the
   * run that has it, once all is over.
   */
  const start = (event: Unbound, options: SendOptions = {}) => {
    const store = network.getStore();
    const count = (runsWith.get(store) ?? 0) + 1;
    runsWith.set(store, count);
    const { runId = `run-${count}`, contextId = 'chat', principalId, ...more } = options;
    const principal = principalId === undefined ? undefined : { id: principalId };
    const started = app.start(event, { runId, contextId, principal, ...more });
    const ended = started.then((run): Promise<ChatRun> => {
      const following = followedRuns.get(run.runId) ?? follow(run, contextId);
      followedRuns.set(run.runId, following);
      return following;
    });
    return { runId, started, ended, cancel: async () => (await started).cancel() };
  };

  return {
    start,
    send: (event: Unbound, options?: SendOptions) => start(event, options).ended,
    /** Resolves once so many events wait in the chat for an agent that is at work. */
    inLine: (count: number, contextId = 'chat') =>
      vi.waitFor(() => {
        const waiting = network.getRunPlaces().waitingIn(storeKeyOf({ contextId }));
        expect(waiting).toHaveLength(count);
      }),
    /** What a page shows that follows the chat, also in the middle of an answer. */
    live: (contextId = 'chat'): ReadonlyArray<ChatMessage> =>
      (followed.get(contextId) ?? []).reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []),
    /**
     * What a page shows: followed live, and the same when it is loaded again, but for what
     * sub-agents say.
     */
    messages(contextId = 'chat'): ReadonlyArray<ChatMessage> {
      const live = this.live(contextId);
      const loaded = chatMessages(conversationOf(eventsOf(contextId)), IN_FULL);
      expect(loaded).toEqual(withoutSubAgents(live));
      return live;
    },
    /** The tool calls the page shows, by the id that the model gave them. */
    calls(contextId = 'chat'): Record<string, ChatToolPart> {
      const parts = this.messages(contextId).flatMap(({ parts }) => [...parts]);
      const calls = parts.filter((part): part is ChatToolPart => part.type === 'tool-call');
      const given = new Map(madeCalls(contextId).map((c) => [c.toolCallId, c.providerCallId]));
      return Object.fromEntries(calls.map((call) => [given.get(call.toolCallId), call]));
    },
    /** The id under which the newest call that the model named `given` is known in the chat. */
    idOf(given: string, contextId = 'chat'): string {
      const made = madeCalls(contextId).filter(({ providerCallId }) => providerCallId === given);
      const newest = made[made.length - 1];
      if (!newest) throw new Error(`The model made no call "${given}".`);
      return newest.toolCallId;
    },
    /** The conversation as the store has it. */
    stored: (contextId = 'chat'): Promise<ConversationState> =>
      app.fold(Conversation, { contextId }) as Promise<ConversationState>,
    close: () => app.stop(),
  };
}

export type Chat = Awaited<ReturnType<typeof openChat>>;

/** Opens chats and closes them after each test. */
export function chats(afterEach: (fn: () => Promise<void>) => void) {
  const open: Chat[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((chat) => chat.close()));
  });
  return async <TDeps extends AnyLayer = never>(
    network: AgentNetwork<TDeps>,
    layers?: LayerInstancesFromDeps<TDeps>,
  ): Promise<Chat> => {
    const chat = await openChat(network, layers);
    open.push(chat);
    return chat;
  };
}
