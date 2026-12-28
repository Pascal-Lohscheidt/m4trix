import type { ChatAssistantMessage, ChatMessage } from '@m4trix/core/chat';
import { useEffect, useRef } from 'react';
import { ToolCall } from './tool-call';
import type { AgentChat } from './types';

type ChatMessagesProps = Pick<AgentChat, 'messages' | 'status' | 'decide'>;

export function ChatMessages({ messages, status, decide }: ChatMessagesProps) {
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6">
      <div className="mx-auto max-w-2xl">
        {messages.length === 0 && status === 'ready' ? (
          <div className="flex h-full items-center justify-center pt-40">
            <p className="text-center text-zinc-500 dark:text-zinc-400">
              Ask about the orders 1001 and 1002, or for a refund.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            {messages.map((message) => (
              <div
                key={message.id}
                className={`flex flex-col gap-3 ${message.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <Parts message={message} status={status} decide={decide} />
                {message.role === 'assistant' && <CutOff status={message.status} />}
                {message.role === 'user' && message.isWaiting && (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">Not read yet.</p>
                )}
              </div>
            ))}
          </div>
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
}

/** Says that an answer is missing, or its end. */
function CutOff({ status }: Pick<ChatAssistantMessage, 'status'>) {
  if (status !== 'cancelled' && status !== 'failed') return null;
  return (
    <p className="text-xs text-zinc-500 dark:text-zinc-400">
      {status === 'cancelled' ? 'Stopped.' : 'Something went wrong here.'}
    </p>
  );
}

type PartsProps = Pick<AgentChat, 'status' | 'decide'> & { message: ChatMessage };

/** What a message is made of, in the order it came. Its reasoning is in the sidebar. */
function Parts({ message, status, decide }: PartsProps) {
  return message.parts.map((part, index) => {
    if (part.type === 'tool-call') {
      return <ToolCall key={part.toolCallId} call={part} status={status} decide={decide} />;
    }
    if (part.type !== 'text') return null;
    return (
      <div
        // Parts are only ever added at the end.
        key={index}
        className={`max-w-[85%] rounded-2xl px-4 py-3 ${
          message.role === 'user'
            ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
            : 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100'
        }`}
      >
        <pre className="whitespace-pre-wrap font-sans text-sm">
          {part.text}
          {part.streaming && (
            <span className="ml-0.5 inline-block h-4 w-0.5 animate-pulse bg-current" />
          )}
        </pre>
      </div>
    );
  });
}
