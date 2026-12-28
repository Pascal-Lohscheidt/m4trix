declare const showProgress: (runId: string, text: string) => void;
declare const showAnswer: (text: string) => void;
declare const showEnd: (name: string) => void;

// #region client
type StreamedEvent = {
  name: string;
  meta: { runId: string; parentRunId?: string; eventId: string };
  payload: unknown;
};

const seen = new Set<string>();

export function onEvent({ name, meta, payload }: StreamedEvent) {
  // After a reconnect, events of a child run may come a second time.
  if (seen.has(meta.eventId)) return;
  seen.add(meta.eventId);

  const { text } = payload as { text: string };
  if (name === 'page-read') showProgress(meta.runId, text); // one line for each child run
  if (name === 'answer') showAnswer(text);
  // A child run has an end of its own, and `parentRunId` tells it from yours.
  if (name.startsWith('m4trix:run.') && !meta.parentRunId) showEnd(name);
}
// #endregion client
