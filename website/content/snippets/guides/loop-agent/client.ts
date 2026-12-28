// #region client
import { applyChatEvent, type ChatMessage } from '@m4trix/core/chat';

/** Sends what the user did, and shows what comes back until the turn is over. */
async function send(
  chatId: string,
  event: { name: string; payload: unknown },
  update: (change: (all: ReadonlyArray<ChatMessage>) => ReadonlyArray<ChatMessage>) => void,
) {
  const response = await fetch(`/api/chat?chat=${encodeURIComponent(chatId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
  });
  if (!response.ok || !response.body) throw new Error(`The chat answered ${response.status}`);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    const frames = (received + value).split('\n\n');
    received = frames.pop() ?? '';
    for (const frame of frames) {
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      if (data) update((all) => applyChatEvent(all, JSON.parse(data.slice('data: '.length))));
    }
  }
}

export const write = (chatId: string, text: string, update: Parameters<typeof send>[2]) =>
  send(chatId, { name: 'chat.user-message', payload: { text } }, update);
// #endregion client

// #region decide
export const decide = (
  chatId: string,
  decision: { toolCallId: string; approved: boolean; reason?: string },
  update: Parameters<typeof send>[2],
) => send(chatId, { name: 'chat.approval-decided', payload: decision }, update);
// #endregion decide
