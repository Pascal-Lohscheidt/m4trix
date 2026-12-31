import { base64Of } from '../base64.js';
import { ChatError } from './chat-error.js';
import type { ChatFile } from './page-events.js';

// This file goes into browser bundles.

/** The files as they go to the server. Those that a page has read already stay as they are. */
export async function readFiles(files: ReadonlyArray<Blob | ChatFile>): Promise<ChatFile[]> {
  try {
    return await Promise.all(files.map((file) => (file instanceof Blob ? readFile(file) : file)));
  } catch (cause) {
    throw new ChatError('refused', 'A file could not be read', { cause });
  }
}

async function readFile(file: Blob & { readonly name?: string }): Promise<ChatFile> {
  return {
    data: base64Of(new Uint8Array(await file.arrayBuffer())),
    mediaType: file.type || 'application/octet-stream',
    ...(file.name && { filename: file.name }),
  };
}
