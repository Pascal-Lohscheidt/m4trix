// This file goes into browser bundles: it imports nothing.

/** One frame of an SSE stream. */
export type SseFrame = {
  /** The last position the stream has named, in this frame or before it. */
  readonly id?: string;
  /** Absent in a frame that only names a position. */
  readonly data?: string;
};

/**
 * Reads an SSE stream by the standard, whatever its chunks are cut at: call the result with each
 * chunk of text, it returns the frames that are whole now. A frame that never gets its empty line
 * is not told, and neither is its position.
 */
export function sseParser(): (chunk: string) => SseFrame[] {
  let rest = '';
  let endedWithCr = false;
  let data: string | undefined;
  /** What the frame being read says; `undefined` when it says nothing about its position. */
  let named: string | undefined;
  let id: string | undefined;

  const readField = (line: string): void => {
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') data = data === undefined ? value : `${data}\n${value}`;
    else if (field === 'id' && !value.includes('\0')) named = value;
  };

  const endFrame = (): SseFrame | undefined => {
    const says = data !== undefined || named !== undefined;
    if (named !== undefined) id = named || undefined;
    const frame = { ...(id !== undefined && { id }), ...(data !== undefined && { data }) };
    data = undefined;
    named = undefined;
    return says ? frame : undefined;
  };

  return (chunk) => {
    // A CRLF that was cut in two is one end of a line.
    const text = endedWithCr && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
    if (chunk !== '') endedWithCr = chunk.endsWith('\r');
    const lines = text.split(/\r\n|\r|\n/);
    lines[0] = rest + lines[0];
    rest = lines.pop() as string;
    const frames: SseFrame[] = [];
    for (const line of lines) {
      if (line !== '') {
        readField(line);
        continue;
      }
      const frame = endFrame();
      if (frame) frames.push(frame);
    }
    return frames;
  };
}
