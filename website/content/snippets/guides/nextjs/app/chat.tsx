// biome-ignore-all lint/suspicious/noArrayIndexKey: parts are only ever added at the end
// #region component
'use client';

import { type ChatMessage, createChat } from '@m4trix/core/chat';
import { type FormEvent, useState, useSyncExternalStore } from 'react';

/** With the `key`, another chat gets a component of its own, and nothing of this one. */
export function Chat({ id }: { id: string }) {
  return <OneChat key={id} id={id} />;
}

function OneChat({ id }: { id: string }) {
  const [chat] = useState(() => createChat({ url: `/api/chat?chat=${encodeURIComponent(id)}` }));
  const { messages, status, error } = useSyncExternalStore(
    chat.subscribe,
    chat.getSnapshot,
    chat.getSnapshot,
  );
  const [text, setText] = useState('');
  const last = messages[messages.length - 1];

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (text.trim() === '') return;
    // If the server does not get it, the user has it back, before what was typed since.
    chat.send(text).catch(() => setText((typed) => `${text} ${typed}`.trim()));
    setText('');
  }

  return (
    <form onSubmit={onSubmit}>
      {messages.map((message) => (
        <Message key={message.id} message={message} decide={chat.decide} />
      ))}
      {(error || (last?.role === 'assistant' && last.status === 'failed')) && (
        <p>That did not work. Please try again.</p>
      )}
      <input value={text} onChange={(event) => setText(event.target.value)} />
      {status === 'running' && (
        <button type="button" onClick={chat.stop}>
          Stop
        </button>
      )}
    </form>
  );
}

type MessageProps = { message: ChatMessage; decide: (id: string, approved: boolean) => void };

function Message({ message, decide }: MessageProps) {
  // The agent is still at work, and has not read it.
  const isWaiting = message.role === 'user' && message.isWaiting;
  return message.parts.map((part, index) => {
    if (part.type === 'text') {
      return (
        <p key={index}>
          {part.text} {isWaiting && <small>waiting</small>}
        </p>
      );
    }
    if (part.type !== 'tool-call') return null;
    return (
      <p key={index}>
        {part.toolName}: {part.state}
        {part.state === 'awaiting-approval' && (
          <>
            {' '}
            {JSON.stringify(part.input)}
            <button type="button" onClick={() => decide(part.toolCallId, true)}>
              Allow
            </button>
            <button type="button" onClick={() => decide(part.toolCallId, false)}>
              Refuse
            </button>
          </>
        )}
      </p>
    );
  });
}
// #endregion component
