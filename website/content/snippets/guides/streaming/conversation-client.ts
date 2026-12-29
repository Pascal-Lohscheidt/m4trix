declare const showQuestion: (text: string) => void;
declare const showToken: (text: string) => void;
declare const dropTokens: () => void;
declare const showAnswer: (text: string) => void;
declare const showError: (message: string) => void;

// #region follow
/** Shows what happens in a chat after `lastEventId`, until you call `close()`. */
export function follow(chat: string, lastEventId?: string) {
  const query = new URLSearchParams({ chat, ...(lastEventId && { lastEventId }) });
  const source = new EventSource(`/api/chat?${query}`);

  source.addEventListener('question', (e) => showQuestion(JSON.parse(e.data).payload.text));
  source.addEventListener('token', (e) => showToken(JSON.parse(e.data).payload.text));
  source.addEventListener('m4trix:run.recovered', () => dropTokens()); // they come again
  source.addEventListener('answer', (e) => showAnswer(JSON.parse(e.data).payload.text));
  source.addEventListener('m4trix:run.failed', (e) => {
    showError(JSON.parse(e.data).payload.error.message);
  });
  source.onerror = () => {
    // It connects again by itself, unless the server has refused it.
    if (source.readyState === EventSource.CLOSED) showError('Load the page again');
  };
  return source;
}
// #endregion follow

// #region send
/** Sends a question. The question itself and its answer come over the stream. */
export async function send(chat: string, text: string) {
  const response = await fetch(`/api/chat?${new URLSearchParams({ chat })}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error(`Not sent: ${await response.text()}`);
  const { runId } = await response.json();
  return runId; // for the stop button
}
// #endregion send
