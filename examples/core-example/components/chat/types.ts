import type { Chat, ChatSnapshot } from '@m4trix/core/chat';

/** What the chat components show and call: a chat of `createChat`, and how it stands now. */
export type AgentChat = ChatSnapshot & Pick<Chat, 'send' | 'decide' | 'stop' | 'reload'>;
