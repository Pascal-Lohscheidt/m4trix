import { Result } from 'effect';
import { base64Of } from './base64.js';
import type { ModelToolContent } from './model/chat-model.js';
import type { ValidationIssue } from './validation-issue.js';

/** What a tool shows the model in place of its output: see `Tool.result`. */
export type ToolContent = ReadonlyArray<ToolContentPart>;

/** A text, or a file that the model can read, such as an image or a PDF. */
export type ToolContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'file';
      /** Such as `image/png`. */
      readonly mediaType: string;
      /** The bytes, or base64. Not a URL: read what is behind it. */
      readonly data: Uint8Array | string;
      readonly filename?: string;
    };

/**
 * On every `ToolResult`. A symbol, because no JSON has one: what a tool has read somewhere never
 * passes for a result with files. The app may have two copies of this package, so both know it.
 */
const TOOL_RESULT: unique symbol = Symbol.for('@m4trix/core/tool-result') as never;

/** An output, and what the model gets to see in place of it. Made by `Tool.result`. */
export class ToolResult<out TOutput> {
  readonly [TOOL_RESULT] = true;

  constructor(
    // A tool may return an object of its own that has an `output`: its type does not come from there.
    readonly output: NoInfer<TOutput>,
    readonly content: ToolContent,
  ) {}
}

/** What the function of a tool may return: its output, or that with something for the model. */
export type ToolReturn<TOutput> = TOutput | ToolResult<TOutput>;

const isToolResult = <TOutput>(value: ToolReturn<TOutput>): value is ToolResult<TOutput> =>
  typeof value === 'object' && value !== null && TOOL_RESULT in value;

/** The output in what a tool returned, and what is to be shown in place of it. */
export const partsOfReturn = <TOutput>(
  returned: ToolReturn<TOutput>,
): { readonly output: TOutput; readonly content?: ToolContent } =>
  isToolResult(returned)
    ? { output: returned.output, content: returned.content }
    : { output: returned };

/**
 * `content` as it is stored and sent: files as base64, and no empty texts, which providers refuse.
 * `undefined` when there is nothing in it. Fails with what is wrong with it.
 */
export function modelContentOf(
  content: unknown,
): Result.Result<ModelToolContent | undefined, ReadonlyArray<ValidationIssue>> {
  if (content === undefined) return Result.succeed(undefined);
  if (!Array.isArray(content)) {
    return Result.fail([{ path: 'content', message: 'Expected a list of texts and files' }]);
  }
  const issues: ValidationIssue[] = [];
  const parts = content.flatMap((part: unknown, index): ModelToolContent => {
    const refuse = (field: string, message: string): [] => {
      issues.push({ path: `content[${index}]${field}`, message });
      return [];
    };
    const { type, text, mediaType, data, filename } = (part ?? {}) as Record<string, unknown>;
    if (type === 'text') {
      if (typeof text !== 'string') return refuse('.text', 'Expected a string');
      return text.trim() === '' ? [] : [{ type, text }];
    }
    if (type !== 'file') return refuse('.type', 'Expected "text" or "file"');
    if (typeof mediaType !== 'string' || !/^[^\s/]+\/[^\s/]+$/.test(mediaType)) {
      return refuse('.mediaType', 'Expected a media type, such as "image/png"');
    }
    if (filename !== undefined && typeof filename !== 'string') {
      return refuse('.filename', 'Expected a string');
    }
    const read = base64In(data);
    if ('problem' in read) return refuse('.data', read.problem);
    return [{ type, mediaType, data: read.base64, ...(filename !== undefined && { filename }) }];
  });
  if (issues.length > 0) return Result.fail(issues);
  return Result.succeed(parts.length > 0 ? parts : undefined);
}

/** The base64 of a file: its bytes, base64, or a `data:` URL with that. */
function base64In(data: unknown): { readonly base64: string } | { readonly problem: string } {
  // Not `instanceof`: bytes may come from another realm.
  if (ArrayBuffer.isView(data)) {
    if (data.byteLength === 0) return { problem: 'The file is empty' };
    return { base64: base64Of(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) };
  }
  if (typeof data !== 'string') return { problem: 'Expected a Uint8Array, or base64' };
  const base64 = data.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (base64 === '') return { problem: 'The file is empty' };
  if (/^[a-z][a-z\d+.-]*:/i.test(base64)) {
    return { problem: 'Expected a Uint8Array, or base64, got a URL: read what is behind it' };
  }
  if (!/^[a-z\d+/]+={0,2}$/i.test(base64)) {
    return { problem: 'Expected a Uint8Array, or base64: this string is something else' };
  }
  return { base64 };
}
