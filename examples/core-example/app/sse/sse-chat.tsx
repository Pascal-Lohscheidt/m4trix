'use client';

import { useSseAgentChat } from '@/app/_hooks/use-sse-agent-chat';
import { AgentChatUi } from '@/components/chat/agent-chat-ui';

export function SseChat({ chatId }: { chatId: string }) {
  return <AgentChatUi chat={useSseAgentChat(chatId)} newChatHref="/sse" />;
}
