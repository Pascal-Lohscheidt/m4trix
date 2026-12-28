declare const show: (text: string) => void;
declare const showError: (message: string) => void;

// #region event-source
export function askWithEventSource(text: string) {
  const payload = encodeURIComponent(JSON.stringify({ text }));
  const source = new EventSource(`/api/chat?payload=${payload}`);

  // Every event has its own name: `source.onmessage` never sees one.
  source.addEventListener('token', (e) => show(JSON.parse(e.data).payload.text));
  source.addEventListener('m4trix:run.failed', (e) => {
    showError(JSON.parse(e.data).payload.error.message);
  });
  // It would connect again when the response ends: close it once the run is over.
  for (const end of ['m4trix:run.completed', 'm4trix:run.failed', 'm4trix:run.cancelled']) {
    source.addEventListener(end, () => source.close());
  }
}
// #endregion event-source

// #region fetch
type StreamedEvent = {
  name: string;
  meta: { runId: string; contextId: string };
  payload: unknown;
};

export async function askWithFetch(text: string, onEvent: (event: StreamedEvent) => void) {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!response.ok || !response.body) throw new Error(`The server answered ${response.status}`);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return; // the server closes the response when the run is over
    const frames = (received + value).split('\n\n');
    received = frames.pop() ?? ''; // the last one may be incomplete
    for (const frame of frames) {
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      if (data) onEvent(JSON.parse(data.slice('data: '.length)));
    }
  }
}
// #endregion fetch

// #region stop
let runId: string | undefined;

export async function send(text: string) {
  runId = undefined; // the run of the message before is over
  await askWithFetch(text, (event) => {
    runId = event.meta.runId;
    // … show the event …
  });
}

export async function stop() {
  if (!runId) return;
  await fetch(`/api/chat?runId=${encodeURIComponent(runId)}`, { method: 'DELETE' });
}
// #endregion stop
