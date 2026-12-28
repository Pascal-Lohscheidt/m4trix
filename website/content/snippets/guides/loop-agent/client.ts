declare function show(snapshot: ChatSnapshot): void;
declare const input: HTMLInputElement;
declare const files: HTMLInputElement;
declare const part: ChatToolPart;
declare const token: string;

// #region client
import { createChat } from '@m4trix/core/chat';

const chat = createChat({ url: '/api/chat?chat=42' });

chat.subscribe(() => show(chat.getSnapshot())); // { messages, status, error }

export async function submit() {
  const text = input.value;
  input.value = '';
  // It did not get to the server, so the user has it back.
  await chat.send(text).catch(() => (input.value = text));
}
// #endregion client

import type { ChatSnapshot, ChatToolPart } from '@m4trix/core/chat';

// #region files
chat.send('What is on this picture?', { files: files.files });
// #endregion files

// #region decide
chat.decide(part.toolCallId, true);
chat.decide(part.toolCallId, false, 'Refunds over 100 euros need a manager');
// #endregion decide

// #region token
createChat({ url: '/api/chat?chat=42', headers: () => ({ authorization: `Bearer ${token}` }) });
// #endregion token
