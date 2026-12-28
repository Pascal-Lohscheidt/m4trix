import {
  type AgentNetworkStore,
  ApprovalDecided,
  chatMessages,
  Conversation,
  FetchEndpoint,
  LoopAgent,
  registerSSEStream,
  UserMessage,
} from '@m4trix/core';
import { assistant } from './assistant';
import { openStore } from './store';

type Chat = Awaited<ReturnType<typeof startChat>>;

let chat: Promise<Chat> | undefined;

/** The chat of this process. The first request starts it. */
export function getChat(): Promise<Chat> {
  chat ??= startChat().catch((error) => {
    chat = undefined; // e.g. the database was not up yet: the next request tries again
    throw error;
  });
  return chat;
}

/**
 * `next dev` loads this file again when you edit the agent. The store stays, and with it the
 * chats. The app with the old code stops, so that there is never more than one.
 */
const kept = globalThis as { chatStore?: AgentNetworkStore; stopChat?: () => Promise<void> };

async function startChat() {
  await kept.stopChat?.();
  kept.chatStore ??= await openStore();
  const app = await LoopAgent.network(assistant, { store: kept.chatStore }).start();
  kept.stopChat = app.stop;

  const paramOf = (request: Request, name: string) =>
    new URL(request.url).searchParams.get(name) ?? crypto.randomUUID();
  const chatIdOf = (request: Request) => paramOf(request, 'chatId');

  // There is no login here, so whoever knows the id of a chat can read it and write in it. With
  // one, let `auth` return the user, `{ allowed: true, principal: { id: user.id } }`, and pass the
  // same `principal` to `app.fold`: then a chat is only there for the user it belongs to.
  const api = app.expose(registerSSEStream({ triggerEvents: [UserMessage, ApprovalDecided] }));
  const endpoint = FetchEndpoint.from(api, {
    requestToContextId: chatIdOf,
    requestToRunId: (request) => paramOf(request, 'runId'),
  });

  return {
    stream: endpoint.handler(),
    stop: endpoint.cancelHandler(),
    load: async (request: Request) =>
      Response.json(chatMessages(await app.fold(Conversation, { contextId: chatIdOf(request) }))),
  };
}
