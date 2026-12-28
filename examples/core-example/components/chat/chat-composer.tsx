import type { ChatError } from '@m4trix/core/chat';
import Link from 'next/link';
import { useState } from 'react';
import type { AgentChat } from './types';

type ChatComposerProps = Pick<AgentChat, 'status' | 'error' | 'send' | 'stop' | 'reload'> & {
  newChatHref: string;
};

export function ChatComposer(props: ChatComposerProps) {
  const { status, error, send, stop, reload, newChatHref } = props;
  const [input, setInput] = useState('');
  const isRunning = status === 'running';

  function submit() {
    const text = input.trim();
    if (!text || status === 'loading') return;
    setInput('');
    // If the server does not get it, it is no longer among the messages: the user has it back,
    // before what was typed since.
    send(text).catch(() => setInput((typed) => `${text}\n${typed}`.trim()));
  }

  return (
    <div className="border-t border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mx-auto mb-2 flex max-w-2xl justify-between gap-3 text-xs text-zinc-500 dark:text-zinc-400">
        <output title={error?.message}>
          {error && noticeOf(error)}
          {error && !isRunning && (
            <button type="button" onClick={reload} className="ml-2 underline">
              Reload
            </button>
          )}
        </output>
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
        {isRunning && (
          <button
            type="button"
            onClick={stop}
            className="h-11 shrink-0 rounded-xl border border-zinc-300 px-5 font-medium text-sm text-zinc-900 hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
          >
            Stop
          </button>
        )}
        <button
          type="button"
          onClick={submit}
          disabled={status === 'loading' || !input.trim()}
          aria-label="Send"
          className="flex h-11 shrink-0 items-center justify-center rounded-xl bg-zinc-900 px-5 font-medium text-white transition-opacity hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
        >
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
        </button>
      </div>
    </div>
  );
}

/** What the user should know. What it says itself is for developers: hover over the notice. */
function noticeOf({ kind, status }: ChatError): string {
  if (kind === 'disconnected') return 'The server cannot be reached.';
  if (kind === 'failed') return 'The agent could not finish its answer.';
  return status === 401 ? 'Please sign in again.' : 'The server did not take that.';
}
