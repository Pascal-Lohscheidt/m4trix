import { describeCause } from './tool-errors.js';

/** The most characters of a tool's output that a model gets: about 25,000 tokens. */
const MAX_OUTPUT_CHARS = 100_000;

/**
 * `text` with a mark for each half of a surrogate pair. That is no character, and a provider that
 * finds one refuses the request, and every later one of the conversation.
 */
export const wholeCharacters = (text: string): string => text.replace(/\p{Surrogate}/gu, '�');

/** `value` as JSON with {@link wholeCharacters}. */
export const jsonText = (value: unknown): string =>
  // JSON writes a half as `\ud83d`, and a backslash as two.
  (JSON.stringify(value) ?? 'null').replace(/\\\\|\\ud[0-9a-f]{3}/g, (found) =>
    found === '\\\\' ? found : '�',
  );

/** A copy of `value` as JSON carries it, with {@link wholeCharacters}. */
export const toJson = (value: unknown): unknown => JSON.parse(jsonText(value));

/** The first `max` characters of `text`, without half of the last one. */
const startOf = (text: string, max: number): string =>
  wholeCharacters(text.slice(0, max).replace(/[\uD800-\uDBFF]$/, ''));

/** `text` as a model gets it: when it is too long, its start and a note of how much is missing. */
export function cutText(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return wholeCharacters(text);
  const start = startOf(text, max);
  return `${start}\n[cut here: ${text.length - start.length} more characters]`;
}

/** `error`, or one with a {@link cutText} when its message is too long for a model. */
export function cutError(error: unknown): unknown {
  const message = describeCause(error);
  const cut = cutText(message);
  return cut === message ? error : new Error(cut);
}

/** A JSON value as a model gets it: a copy, or a {@link cutText} of its JSON when it is too long. */
export function cutJson(value: unknown): unknown {
  if (typeof value === 'string') return cutText(value);
  const json = jsonText(value);
  return json.length <= MAX_OUTPUT_CHARS ? JSON.parse(json) : cutText(json);
}

/** `text` on one line and not longer than `max` characters. */
export function oneLine(text: string, max = 200): string {
  const line = text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return line.length <= max ? wholeCharacters(line) : `${startOf(line, max - 1)}…`;
}
