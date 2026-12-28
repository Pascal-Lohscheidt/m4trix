// #region component
'use client';

import { type FollowedEvent, followRun } from '@m4trix/core/chat';
import { type FormEvent, useState } from 'react';

export function Chat() {
  const [answer, setAnswer] = useState('');

  function show({ name, payload }: FollowedEvent) {
    if (name === 'answer') setAnswer((payload as { text: string }).text);
    if (name === 'm4trix:run.failed') setAnswer('Something went wrong.');
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = new FormData(event.currentTarget).get('text');
    try {
      for await (const event of followRun('/api/chat', { start: { text } })) show(event);
    } catch (error) {
      setAnswer(String(error)); // e.g. the server could not be reached
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <input name="text" />
      <button type="submit">Ask</button>
      <p>{answer}</p>
    </form>
  );
}
// #endregion component
