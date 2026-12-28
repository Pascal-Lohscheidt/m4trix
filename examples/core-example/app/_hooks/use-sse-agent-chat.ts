'use client';

import type { RunFailedPayload } from '@m4trix/core';
import { applyChatEvent, type ChatEventLike, type ChatMessage } from '@m4trix/core/chat';
import { useCallback, useEffect, useRef, useState } from 'react';
import { followRun, isRunEnd } from '@/app/_lib/follow-run';
import type { AgentChat } from '@/components/chat/types';

type Run = { runId: string; lastEventId?: string };

const urlOf = (params: { chatId: string; runId?: string }) =>
  `/sse/api?${new URLSearchParams(params)}`;

export function useSseAgentChat(chatId: string): AgentChat {
  const [messages, setMessages] = useState<ReadonlyArray<ChatMessage>>([]);
  const [status, setStatus] = useState<AgentChat['status']>('loading');
  const [notice, setNotice] = useState<string>();
  const runId = useRef<string>(undefined);
  /** Aborts when the user leaves the chat. */
  const leave = useRef<AbortSignal>(undefined);

  /** Shows what happens in a run until it ends: one that `start` begins, or one that goes on. */
  const follow = useCallback(
    async (run: Run, signal: AbortSignal, start?: { name: string; payload: unknown }) => {
      runId.current = run.runId;
      setStatus('running');
      setNotice(undefined);
      try {
        const events = followRun(urlOf({ chatId, runId: run.runId }), { ...run, start, signal });
        for await (const { event, lastEventId } of events) {
          setMessages((all) => applyChatEvent(all, event));
          if (isRunEnd(event)) {
            sessionStorage.removeItem(chatId);
            setNotice(noticeOf(event));
          } else {
            // So that the page can go on with this run after a reload.
            sessionStorage.setItem(chatId, JSON.stringify({ ...run, lastEventId }));
          }
        }
      } catch (error) {
        setNotice(String(error));
      }
      if (!signal.aborted) setStatus('idle');
    },
    [chatId],
  );

  /** Shows the stored chat, and goes on with the run that the page was left in, if there is one. */
  const load = useCallback(
    async (signal: AbortSignal) => {
      const response = await fetch(urlOf({ chatId }), { signal });
      if (!response.ok) throw new Error(`The chat could not be loaded (${response.status})`);
      setMessages(await response.json());
      const left = sessionStorage.getItem(chatId);
      sessionStorage.removeItem(chatId);
      if (left) await follow(JSON.parse(left), signal);
      else setStatus('idle');
    },
    [chatId, follow],
  );

  useEffect(() => {
    const page = new AbortController();
    leave.current = page.signal;
    load(page.signal).catch((error) => {
      if (!page.signal.aborted) setNotice(String(error));
    });
    return () => page.abort();
  }, [load]);

  const run = (name: string, payload: unknown) => {
    if (status !== 'idle' || !leave.current) return;
    follow({ runId: crypto.randomUUID() }, leave.current, { name, payload });
  };

  return {
    messages,
    status,
    notice,
    send: (text) => run('chat.user-message', { text }),
    decide: (toolCallId, approved) => run('chat.approval-decided', { toolCallId, approved }),
    stop: () => {
      // The run then ends with `m4trix:run.cancelled`, which comes over its stream like the rest.
      fetch(urlOf({ chatId, runId: runId.current }), { method: 'DELETE' });
    },
  };
}

function noticeOf({ name, payload }: ChatEventLike): string | undefined {
  if (name === 'm4trix:run.cancelled') return 'Stopped.';
  if (name === 'm4trix:run.failed') return (payload as RunFailedPayload).error.message;
}
