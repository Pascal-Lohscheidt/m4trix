import { cutJson, cutText, jsonText, oneLine } from '../text.js';
import { asAnswer } from '../tool-errors.js';
import { isRecord } from './json-schema-tool.js';

const shown = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? oneLine(value) : undefined;

const note = (what: string, parts: ReadonlyArray<unknown>): string =>
  `[${what}: ${parts.filter((part) => part !== undefined).join(', ')}]`;

/** Size of a file given as base64. */
const sizeOf = (data: unknown): string | undefined =>
  typeof data === 'string' ? `${Math.ceil((data.length * 3) / 4 / 1024)} kB` : undefined;

/** One part of a result as text; what cannot be handed to a model as a note of what it was. */
function textOfPart(part: unknown): string {
  if (!isRecord(part)) return note('left out', ['unknown']);
  const { type, resource } = part;
  if (type === 'text' && typeof part.text === 'string') return part.text;
  if (type === 'image' || type === 'audio') {
    return note('left out', [shown(part.mimeType) ?? type, sizeOf(part.data)]);
  }
  if (type === 'resource_link') {
    return note('link', [shown(part.uri), shown(part.name), shown(part.description)]);
  }
  if (type === 'resource' && isRecord(resource)) {
    const { uri, mimeType, text, blob } = resource;
    if (typeof text === 'string') return `${shown(uri) ?? 'resource'}:\n${text}`;
    return note('left out', [shown(uri) ?? 'resource', shown(mimeType), sizeOf(blob)]);
  }
  return note('left out', [shown(type) ?? 'unknown']);
}

/** The result of a `tools/call` as the output of a tool. Throws when it is an error. */
export function outputOf(result: unknown): unknown {
  const { content, structuredContent, isError } = isRecord(result) ? result : {};
  const text = cutText((Array.isArray(content) ? content : []).map(textOfPart).join('\n'));
  // `null` comes from servers that write out what they leave empty; a real one is in the text too.
  const structured = structuredContent === null ? undefined : structuredContent;
  if (isError === true) {
    const said = text || (structured === undefined ? '' : cutText(jsonText(structured)));
    throw asAnswer(new Error(said || 'The server says the call failed, and not why.'));
  }
  return structured === undefined ? text || '(no output)' : cutJson(structured);
}
