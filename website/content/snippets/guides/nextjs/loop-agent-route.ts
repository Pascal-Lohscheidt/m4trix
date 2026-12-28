declare const support: LoopAgent;

// #region route
import { type AgentNetworkStore, chatEndpoint, LoopAgent } from '@m4trix/core';
import { createInMemoryNetworkStore } from '@m4trix/core';

// `next dev` loads this file again when you edit it: the chats stay.
const kept = globalThis as { chatStore?: AgentNetworkStore };
kept.chatStore ??= createInMemoryNetworkStore();
const network = LoopAgent.network(support, { store: kept.chatStore });

export const { GET, POST, DELETE } = chatEndpoint(() => network.start());
// #endregion route
