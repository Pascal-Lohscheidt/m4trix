import { type AgentNetworkStore, chatEndpoint, LoopAgent } from '@m4trix/core';
import { assistant } from './assistant';
import { openStore } from './store';

/**
 * `next dev` loads this file again when you edit the agent. The store stays, and with it the
 * chats. The app with the old code stops, so that there is never more than one.
 */
const kept = globalThis as { chatStore?: AgentNetworkStore; stopChat?: () => Promise<void> };

async function startApp() {
  await kept.stopChat?.();
  kept.chatStore ??= await openStore();
  const app = await LoopAgent.network(assistant, { store: kept.chatStore, name: 'chat' }).start();
  kept.stopChat = app.stop;
  return app;
}

/**
 * `GET` loads the chat that `?chat=` names, `POST` takes a message or a decision and streams what
 * the agent does, `DELETE` is the stop button. The first request starts the app.
 *
 * There is no login here, so whoever knows the id of a chat can read it and write in it. With one,
 * add `{ auth }` that says who a request is from: `{ allowed: true, principal: { id: user.id } }`.
 * Then a chat is only there for the user it belongs to.
 */
export const { GET, POST, DELETE } = chatEndpoint(startApp);
