// biome-ignore-all lint/suspicious/noArrayIndexKey: parts are only ever added at the end
// #region component
'use client';

import { type ChatMessage, createChat } from '@m4trix/core/chat';
import { type FormEvent, useState, useSyncExternalStore } from 'react';

export function Chat({ id }: { id: string }) {
  const [chat] = useState(() => createChat({ url: `/api/chat?chat=${encodeURIComponent(id)}` }));
  const { messages, status, error } = useSyncExternalStore(
    chat.subscribe,
    chat.getSnapshot,
    chat.getSnapshot,
  );
  const [text, setText] = useState('');

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (status === 'running') return;
    setText('');
    // It did not get to the server, so the user has it back.
    chat.send(text).catch(() => setText(text));
  }

  return (
    <form onSubmit={onSubmit}>
      {messages.map((message) => (
        <Message key={message.id} message={message} decide={chat.decide} />
      ))}
      {error && <p>That did not work. Please try again.</p>}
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
  return message.parts.map((part, index) => {
    if (part.type === 'text') return <p key={index}>{part.text}</p>;
    if (part.type !== 'tool-call') return null;
    return (
      <p key={index}>
        {part.toolName}: {part.state}
        {part.state === 'awaiting-approval' && (
          <button type="button" onClick={() => decide(part.toolCallId, true)}>
            Allow {JSON.stringify(part.input)}
          </button>
        )}
      </p>
    );
  });
}
// #endregion component
