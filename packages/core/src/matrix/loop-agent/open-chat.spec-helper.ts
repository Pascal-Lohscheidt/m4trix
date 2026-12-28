import { Effect, Fiber, Queue, type Schema as S } from 'effect';
import { expect } from 'vitest';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import { type EventPlane, inspectEventPlane } from '../agent-network/event-plane.js';
import type { RunOutcome } from '../agent-network/run-lifecycle.js';
import { applyChatEvent } from '../chat/apply-chat-event.js';
import {
  conversationOf,
  type StoredChatEvent,
  type Unbound,
} from '../chat/chat-history.spec-helper.js';
import type { ChatMessage, ChatToolPart } from '../chat/chat-message.js';
import { chatMessages } from '../chat/chat-messages.js';
import type { DependencyLayerDef, LayerInstancesFromDeps } from '../dependency-layer.js';
import { ChannelName } from '../identifiers/channel-name.js';

type AnyLayer = DependencyLayerDef<string, unknown, S.Constraint>;

export type ChatRun = {
  readonly runId: string;
  readonly outcome: RunOutcome;
  /** All events of the run, the deltas too, in order. */
  readonly events: ReadonlyArray<StoredChatEvent>;
  /** The payloads of the events of this definition. */
  of<P>(event: { readonly name: string; readonly make: (payload: never) => { payload: P } }): P[];
};

type SendOptions = {
  readonly runId?: string;
  readonly contextId?: string;
  readonly principalId?: string;
};

/**
 * A chat with a running network. The one place in these specs that knows how a network is started
 * and an event published.
 */
export async function openChat<TDeps extends AnyLayer = never>(
  network: AgentNetwork<TDeps>,
  layers?: LayerInstancesFromDeps<TDeps>,
) {
  const events: StoredChatEvent[] = [];
  let runs = 0;
  let opened: (plane: EventPlane) => void;
  const ready = new Promise<EventPlane>((resolve) => {
    opened = resolve;
  });
  const main = ChannelName('main');
  const fiber = Effect.runFork(
    Effect.gen(function* () {
      const plane = yield* network.run({ layers } as never);
      const queue = yield* plane.subscribe(main);
      opened(plane);
      while (true) events.push((yield* Queue.take(queue)) as StoredChatEvent);
    }).pipe(Effect.scoped),
  );
  const failed = Effect.runPromise(Fiber.join(fiber));
  const plane = await Promise.race([ready, failed]);

  const eventsOf = (contextId: string) => events.filter(({ meta }) => meta.contextId === contextId);

  /** Publishes an event in a run of its own. `ended` resolves once all is over. */
  const start = (event: Unbound, options: SendOptions = {}) => {
    const { runId = `run-${++runs}`, contextId = 'chat', principalId } = options;
    const meta = { runId, contextId, ...(principalId ? { principalId } : {}) };
    const published = Effect.runPromise(plane.publish(main, { ...event, meta }));
    const ended = published.then(async (): Promise<ChatRun> => {
      const outcome = await Effect.runPromise(plane.awaitRunEnd(runId));
      const isEnd = ({ name, meta }: StoredChatEvent) =>
        meta.runId === runId && name === `m4trix:run.${outcome.status}`;
      while (!events.some(isEnd) || inspectEventPlane(plane).activeRuns > runningNow()) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      running.delete(runId);
      const own = events.filter(({ meta }) => meta.runId === runId);
      return {
        runId,
        outcome,
        events: own,
        of: ({ name }) => own.filter((e) => e.name === name).map(({ payload }) => payload) as never,
      };
    });
    running.add(runId);
    return {
      runId,
      ended,
      cancel: () =>
        Effect.runPromise(
          plane.endRun(
            { runId, contextId },
            { status: 'cancelled', payload: { reason: 'requested' } },
          ),
        ),
    };
  };
  const running = new Set<string>();
  const runningNow = () => running.size - 1;

  return {
    plane,
    start,
    send: (event: Unbound, options?: SendOptions) => start(event, options).ended,
    /** What a page shows: followed live, and the same when it is loaded again. */
    messages(contextId = 'chat'): ReadonlyArray<ChatMessage> {
      const followed = eventsOf(contextId).reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);
      expect(chatMessages(conversationOf(eventsOf(contextId)))).toEqual(followed);
      return followed;
    },
    /** The tool calls the page shows, by id. */
    calls(contextId = 'chat'): Record<string, ChatToolPart> {
      const parts = this.messages(contextId).flatMap(({ parts }) => [...parts]);
      const calls = parts.filter((part): part is ChatToolPart => part.type === 'tool-call');
      return Object.fromEntries(calls.map((call) => [call.toolCallId, call]));
    },
    close: () => Effect.runPromise(Fiber.interrupt(fiber)),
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
