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
  const text = input.value.trim();
  if (text === '') return;
  const sent = chat.send(text);
  input.value = '';
  // If the server does not get it, the user has it back, before what was typed since.
  await sent.catch(() => (input.value = `${text} ${input.value}`.trim()));
}

// #endregion client

import type { ChatSnapshot, ChatToolPart } from '@m4trix/core/chat';

// #region follow
createChat({ url: '/api/chat?chat=42', follow: true });
// #endregion follow

// #region files
chat.send('What is on this picture?', { files: files.files });
// #endregion files

declare const upload: (file: File) => Promise<string>;
declare const photo: File;

// #region file-url
const data = await upload(photo); // your own: puts it into your storage, returns its https URL
chat.send('What is on this picture?', { files: [{ data, mediaType: photo.type }] });
// #endregion file-url

// #region decide
chat.decide(part.toolCallId, true);
chat.decide(part.toolCallId, false, 'Refunds over 100 euros need a manager');
// #endregion decide

// #region token
createChat({ url: '/api/chat?chat=42', headers: () => ({ authorization: `Bearer ${token}` }) });
// #endregion token
