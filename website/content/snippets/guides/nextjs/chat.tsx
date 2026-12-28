// #region component
'use client';

import { type FormEvent, useState } from 'react';

export function Chat() {
  const [answer, setAnswer] = useState('');

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = new FormData(event.currentTarget).get('text');
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!response.ok || !response.body) return setAnswer(await response.text());

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let received = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      const frames = (received + value).split('\n\n');
      received = frames.pop() ?? '';
      for (const frame of frames) {
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (!data) continue; // a heartbeat
        const { name, payload } = JSON.parse(data.slice('data: '.length));
        if (name === 'answer') setAnswer(payload.text);
        if (name === 'm4trix:run.failed') setAnswer(`Error: ${payload.error.message}`);
      }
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
