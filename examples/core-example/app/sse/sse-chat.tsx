'use client';

import { createChat } from '@m4trix/core/chat';
import { useState, useSyncExternalStore } from 'react';
import { AgentChatUi } from '@/components/chat/agent-chat-ui';

/** For another chat, give it another `key`: it holds one from its first render on. */
export function SseChat({ chatId }: { chatId: string }) {
  const [chat] = useState(() => createChat({ url: `/sse/api?chat=${encodeURIComponent(chatId)}` }));
  const snapshot = useSyncExternalStore(chat.subscribe, chat.getSnapshot, chat.getSnapshot);

  return <AgentChatUi chat={{ ...chat, ...snapshot }} newChatHref="/sse" />;
}
