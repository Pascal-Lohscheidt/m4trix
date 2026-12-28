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

// #region follow
import { followRun, isRunEnd } from '@m4trix/core/chat';

export async function ask(text: string) {
  for await (const event of followRun('/api/chat', { start: { text } })) {
    if (event.name === 'token') show((event.payload as { text: string }).text);
    if (isRunEnd(event) && event.name === 'm4trix:run.failed') {
      showError(event.payload.error.message);
    }
  }
}
// #endregion follow

// #region resume
export async function goOn() {
  const lastEventId = sessionStorage.getItem('position');
  if (!lastEventId) return;
  for await (const event of followRun('/api/chat', { lastEventId })) {
    sessionStorage.setItem('position', event.lastEventId ?? '');
    // … show the event …
  }
}
// #endregion resume

// #region stop
let runId: string | undefined;

export async function send(text: string) {
  runId = undefined; // the run of the message before is over
  for await (const event of followRun('/api/chat', { start: { text } })) {
    runId = event.meta.runId;
    // … show the event …
  }
}

export async function stop() {
  if (!runId) return;
  await fetch(`/api/chat?runId=${encodeURIComponent(runId)}`, { method: 'DELETE' });
}
// #endregion stop
