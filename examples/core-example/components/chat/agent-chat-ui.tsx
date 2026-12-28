import { ChatComposer } from './chat-composer';
import { ChatMessages } from './chat-messages';
import { ReasoningSidebar } from './reasoning-sidebar';
import type { AgentChat } from './types';

type AgentChatUiProps = {
  chat: AgentChat;
  /** Where a new chat begins. */
  newChatHref: string;
};

export function AgentChatUi({ chat, newChatHref }: AgentChatUiProps) {
  return (
    <div className="flex h-[calc(100vh-72px)] min-h-[600px] bg-zinc-50 dark:bg-zinc-950">
      <main className="flex min-w-0 flex-1 flex-col">
        <ChatMessages {...chat} />
        <ChatComposer {...chat} newChatHref={newChatHref} />
      </main>
      <ReasoningSidebar messages={chat.messages} />
    </div>
  );
}
