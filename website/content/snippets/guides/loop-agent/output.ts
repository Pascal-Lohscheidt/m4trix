import { triage } from './options';
// #region read
import { type AssistantMessage, outputOf } from '@m4trix/core';

export function show(message: typeof AssistantMessage.payload.Type) {
  const answer = outputOf(triage, message);
  //    ^?
  if (!answer) return `No answer (${message.stopped})`;
  return answer.urgent ? `Now: ${answer.topic}` : answer.topic;
}
// #endregion read
