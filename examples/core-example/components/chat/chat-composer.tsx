import Link from 'next/link';
import { useState } from 'react';
import type { AgentChat } from './types';

type ChatComposerProps = Pick<AgentChat, 'status' | 'notice' | 'send' | 'stop'> & {
  newChatHref: string;
};

export function ChatComposer({ status, notice, send, stop, newChatHref }: ChatComposerProps) {
  const [input, setInput] = useState('');
  const isRunning = status === 'running';

  function submit() {
    const text = input.trim();
    if (!text || status !== 'idle') return;
    setInput('');
    send(text);
  }

  return (
    <div className="border-t border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mx-auto mb-2 flex max-w-2xl justify-between gap-3 text-xs text-zinc-500 dark:text-zinc-400">
        <output>{notice}</output>
        <Link href={newChatHref} prefetch={false} className="shrink-0 hover:underline">
          New chat
        </Link>
      </div>
      <div className="mx-auto flex max-w-2xl gap-3">
        <textarea
          className="min-h-[44px] max-h-32 flex-1 resize-none rounded-xl border border-zinc-300 bg-zinc-50 px-4 py-3 text-zinc-900 placeholder-zinc-500 focus:border-zinc-500 focus:outline-none focus:ring-1 focus:ring-zinc-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100 dark:placeholder-zinc-400"
          rows={1}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Type a message..."
        />
        <button
          type="button"
          onClick={isRunning ? stop : submit}
          disabled={status === 'loading' || (!isRunning && !input.trim())}
          aria-label={isRunning ? 'Stop' : 'Send'}
          className="flex h-11 shrink-0 items-center justify-center rounded-xl bg-zinc-900 px-5 font-medium text-white transition-opacity hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
        >
          {isRunning ? (
            <span className="text-sm">Stop</span>
          ) : (
            <svg
              aria-hidden="true"
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 19l9 2-9-18-9 2 9 18z"
              />
            </svg>
          )}
        </button>
      </div>
    </div>
  );
}
