declare const id: string;

// #region page
import { createChat } from '@m4trix/core/chat';

const chat = createChat({
  url: `https://api.example.com/chat?chat=${id}`,
  fetch: (url, init) => fetch(url, { ...init, credentials: 'include' }),
});
// #endregion page

export { chat };
