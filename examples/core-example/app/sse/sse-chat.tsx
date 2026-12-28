'use client';

import { createChat } from '@m4trix/core/chat';
import { useState, useSyncExternalStore } from 'react';
import { AgentChatUi } from '@/components/chat/agent-chat-ui';

/** With the `key`, another chat gets a component of its own, and nothing of this one. */
export function SseChat({ chatId }: { chatId: string }) {
  return <OneChat key={chatId} chatId={chatId} />;
}

function OneChat({ chatId }: { chatId: string }) {
  // With `follow`, what happens in another tab is here at once. It costs one connection per page.
  const [chat] = useState(() =>
    createChat({ url: `/sse/api?chat=${encodeURIComponent(chatId)}`, follow: true }),
  );
  const snapshot = useSyncExternalStore(chat.subscribe, chat.getSnapshot, chat.getSnapshot);

  return <AgentChatUi chat={{ ...chat, ...snapshot }} newChatHref="/sse" />;
}
