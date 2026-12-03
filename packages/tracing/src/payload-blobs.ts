import { createHash } from 'node:crypto';
import { isTruncatedPayload } from './payload-policy.js';

export type PayloadBlobKind = 'media' | 'part';

export type PayloadBlobRef = {
  $m4trixBlob: string;
  kind: PayloadBlobKind;
  mediaType: string;
  bytes: number;
  sha256: string;
  encoding?: 'base64' | 'json';
};

export type StoredMediaBlob = {
  $m4trixBlobData: true;
  kind: 'media';
  mediaType: string;
  encoding: 'base64';
  data: string;
  bytes: number;
  sha256: string;
};

export type ExtractPayloadBlobsOptions = {
  traceId: string;
  extractMedia?: boolean;
  dedupeParts?: boolean;
  minPartBytes?: number;
  putBlob: (path: string, value: unknown) => Promise<string>;
  writtenHashes?: Set<string>;
};

export type ResolvePayloadBlobsOptions = {
  inlineMedia?: boolean;
  /** When set, restricts resolved `$m4trixBlob` refs strictly to `traces/<traceId>/payloads/_blobs/<64-hex>.json`. */
  traceId?: string;
};

export const DEFAULT_MIN_PART_BYTES = 1024;

const BLOB_MARKER_KEY = '$m4trixBlob';
const ESCAPED_MARKER_KEY = '$m4trixEscaped';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const TRACE_PAYLOAD_REF_RE = /^traces\/([^/\\]+)\/payloads\/.+$/;
const BLOB_FILENAME_HASH_RE = /\/_blobs\/([0-9a-f]{64})\.json$/;

const DATA_URL_RE =
  /^data:((?:image\/[a-z0-9.+-]+)|application\/pdf)(?:;[^;,]+)*;base64,([\s\S]+)$/i;

const DEDUPE_CONTAINER_KEYS = new Set(['tools', 'toolConfig', 'system']);

const MESSAGE_ROLES = new Set([
  'system',
  'developer',
  'user',
  'assistant',
  'tool',
  'function',
  'human',
  'ai',
  'model',
]);

const MESSAGE_TYPES = new Set([
  'human',
  'ai',
  'system',
  'tool',
  'function',
  'chat',
  'message',
  'developer',
]);

export function isPayloadBlobRef(value: unknown): value is PayloadBlobRef {
  if (!isRecord(value)) return false;
  return (
    typeof value.$m4trixBlob === 'string' &&
    value.$m4trixBlob.length > 0 &&
    (value.kind === 'media' || value.kind === 'part') &&
    typeof value.mediaType === 'string' &&
    typeof value.bytes === 'number' &&
    typeof value.sha256 === 'string' &&
    (value.encoding === undefined || value.encoding === 'base64' || value.encoding === 'json')
  );
}

export function isStoredMediaBlob(value: unknown): value is StoredMediaBlob {
  if (!isRecord(value)) return false;
  return (
    value.$m4trixBlobData === true &&
    value.kind === 'media' &&
    typeof value.mediaType === 'string' &&
    value.encoding === 'base64' &&
    typeof value.data === 'string' &&
    typeof value.bytes === 'number' &&
    typeof value.sha256 === 'string'
  );
}

/**
 * Returns `true` iff `ref` strictly matches `traces/<traceId>/payloads/_blobs/<64-hex>.json`
 * and `traceId` is a safe path segment (non-empty, containing no `/`, `\`, or `..`).
 */
export function isValidTraceBlobRef(ref: string, traceId: string): boolean {
  if (!isSafeTraceId(traceId)) return false;
  const prefix = `traces/${traceId}/payloads/_blobs/`;
  if (!ref.startsWith(prefix) || !ref.endsWith('.json')) return false;
  const hash = ref.slice(prefix.length, -'.json'.length);
  return SHA256_HEX_RE.test(hash);
}

/** Extracts a safe `traceId` from a payload ref of the form `traces/<traceId>/payloads/...`. */
export function extractTraceIdFromPayloadRef(ref: string): string | undefined {
  const match = TRACE_PAYLOAD_REF_RE.exec(ref);
  if (!match) return undefined;
  const traceId = match[1];
  return isSafeTraceId(traceId) ? traceId : undefined;
}

/** Extracts the 64-hex SHA-256 hash from a `_blobs/<sha256>.json` ref path, if present. */
export function extractBlobHashFromRef(ref: string): string | undefined {
  const match = BLOB_FILENAME_HASH_RE.exec(ref);
  return match ? match[1] : undefined;
}

/** Returns `true` when `value` is an escaped wrapper `{ $m4trixEscaped: <object> }`. */
export function isEscapedPayloadObject(
  value: unknown,
): value is { $m4trixEscaped: Record<string, unknown> } {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === ESCAPED_MARKER_KEY && isRecord(value.$m4trixEscaped);
}

/** Computes the canonical JSON SHA-256 hex digest matching part blob content-addressing. */
export function hashCanonicalPayload(value: unknown): string {
  return sha256Hex(Buffer.from(canonicalJson(value), 'utf-8'));
}

/** Computes the SHA-256 hex digest of base64-encoded media bytes. */
export function hashBase64Media(base64Data: string): string {
  return sha256Hex(Buffer.from(base64Data.replace(/\s+/g, ''), 'base64'));
}

/**
 * Walks `payload` recursively (cycle-safe), extracting base64 images/PDFs into content-addressed
 * media blobs and optionally deduplicating repeated large payload parts (tool definitions, system
 * prompts, and individual message objects) per trace.
 */
export async function extractPayloadBlobs<T = unknown>(
  payload: T,
  options: ExtractPayloadBlobsOptions,
): Promise<T> {
  const extractMedia = options.extractMedia !== false;
  const dedupeParts = options.dedupeParts === true;

  const minPartBytes = Math.max(0, options.minPartBytes ?? DEFAULT_MIN_PART_BYTES);
  const writtenHashes = options.writtenHashes ?? new Set<string>();
  const ancestors = new Set<object>();

  const storeBlob = async (sha256: string, blobValue: unknown): Promise<string> => {
    const path = blobPath(options.traceId, sha256);
    if (!writtenHashes.has(sha256)) {
      await options.putBlob(path, blobValue);
      writtenHashes.add(sha256);
    }
    return path;
  };

  const storeMedia = async (mediaType: string, decoded: DecodedMedia): Promise<PayloadBlobRef> => {
    const normalizedMediaType = mediaType.trim().toLowerCase();
    const blob: StoredMediaBlob = {
      $m4trixBlobData: true,
      kind: 'media',
      mediaType: normalizedMediaType,
      encoding: 'base64',
      data: decoded.data,
      bytes: decoded.bytes,
      sha256: decoded.sha256,
    };
    const refPath = await storeBlob(decoded.sha256, blob);
    return {
      $m4trixBlob: refPath,
      kind: 'media',
      mediaType: normalizedMediaType,
      bytes: decoded.bytes,
      sha256: decoded.sha256,
      encoding: 'base64',
    };
  };

  const maybeDedupePart = async (value: unknown): Promise<{ changed: boolean; value: unknown }> => {
    if (value === null || value === undefined) return { changed: false, value };
    if (isPayloadBlobRef(value) || isTruncatedPayload(value)) return { changed: false, value };

    const json = canonicalJson(value);
    const bytes = Buffer.byteLength(json, 'utf-8');
    if (bytes < minPartBytes) return { changed: false, value };

    const sha256 = sha256Hex(Buffer.from(json, 'utf-8'));
    const refPath = await storeBlob(sha256, JSON.parse(json) as unknown);
    const ref: PayloadBlobRef = {
      $m4trixBlob: refPath,
      kind: 'part',
      mediaType: 'application/json',
      bytes,
      sha256,
      encoding: 'json',
    };
    return { changed: true, value: ref };
  };

  const walk = async (
    value: unknown,
    allowDedupe: boolean,
    inMessageArray: boolean,
  ): Promise<{ changed: boolean; value: unknown }> => {
    if (typeof value === 'string') {
      if (!extractMedia) return { changed: false, value };
      const parsed = parseMediaDataUrl(value);
      if (!parsed) return { changed: false, value };
      return { changed: true, value: await storeMedia(parsed.mediaType, parsed.decoded) };
    }

    if (typeof value !== 'object' || value === null) {
      return { changed: false, value };
    }
    if (value instanceof Date || value instanceof Error || value instanceof Uint8Array) {
      return { changed: false, value };
    }
    if (isTruncatedPayload(value)) {
      return { changed: false, value };
    }
    if (ancestors.has(value)) {
      return { changed: false, value };
    }

    // Unwrap objects with custom `toJSON` (such as LangChain message instances) before inspecting.
    const unwrapped = unwrapToJson(value);
    if (unwrapped !== value) {
      ancestors.add(value);
      try {
        const result = await walk(unwrapped, allowDedupe, inMessageArray);
        return result.changed ? result : { changed: false, value };
      } finally {
        ancestors.delete(value);
      }
    }

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        let changed = false;
        const out = new Array<unknown>(value.length);
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          const itemIsMessageArray = inMessageArray && Array.isArray(item);
          const itemIsMessageCandidate =
            allowDedupe &&
            !Array.isArray(item) &&
            isObjectCandidate(item) &&
            (inMessageArray || looksLikeMessageObject(item));

          if (itemIsMessageCandidate) {
            const inner = await walk(item, false, false);
            const deduped = await maybeDedupePart(inner.value);
            if (deduped.changed) {
              out[i] = deduped.value;
              changed = true;
            } else if (inner.changed) {
              out[i] = inner.value;
              changed = true;
            } else {
              out[i] = item;
            }
          } else {
            const walked = await walk(item, allowDedupe, itemIsMessageArray);
            out[i] = walked.value;
            if (walked.changed) changed = true;
          }
        }
        return changed ? { changed: true, value: out } : { changed: false, value };
      }

      const record = value as Record<string, unknown>;

      // Escape any pre-existing untrusted object carrying our internal blob/escape markers so
      // user or model payloads can never forge a `$m4trixBlob` reference.
      if (hasReservedBlobMarker(record)) {
        const escapedInner: Record<string, unknown> = {};
        for (const [key, entryValue] of Object.entries(record)) {
          const walked = await walk(entryValue, allowDedupe, false);
          escapedInner[key] = walked.value;
        }
        return { changed: true, value: { [ESCAPED_MARKER_KEY]: escapedInner } };
      }

      if (extractMedia) {
        const anthropicResult = await tryExtractAnthropicBlock(record, storeMedia, (child) =>
          walk(child, allowDedupe, false),
        );
        if (anthropicResult) return { changed: true, value: anthropicResult };

        const bedrockResult = await tryExtractBedrockBlock(record, storeMedia, (child) =>
          walk(child, allowDedupe, false),
        );
        if (bedrockResult) return { changed: true, value: bedrockResult };
      }

      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, entryValue] of Object.entries(record)) {
        if (
          allowDedupe &&
          DEDUPE_CONTAINER_KEYS.has(key) &&
          isDedupeContainerValue(key, entryValue)
        ) {
          const inner = await walk(entryValue, false, false);
          const deduped = await maybeDedupePart(inner.value);
          if (deduped.changed) {
            out[key] = deduped.value;
            changed = true;
          } else if (inner.changed) {
            out[key] = inner.value;
            changed = true;
          } else {
            out[key] = entryValue;
          }
          continue;
        }

        const nextInMessageArray = key === 'messages' && Array.isArray(entryValue);
        const walked = await walk(entryValue, allowDedupe, nextInMessageArray);
        out[key] = walked.value;
        if (walked.changed) changed = true;
      }

      return changed ? { changed: true, value: out } : { changed: false, value };
    } finally {
      ancestors.delete(value);
    }
  };

  const result = await walk(payload, dedupeParts, false);
  return result.value as T;
}

/**
 * Recursively resolves `PayloadBlobRef` entries in `value`.
 * - `kind: 'part'` refs are always fetched via `getJson` (memoized per call) and resolved
 *   recursively.
 * - `kind: 'media'` refs stay intact by default; when `inlineMedia: true`, the `StoredMediaBlob`
 *   is fetched and returned in their place.
 */
export async function resolvePayloadBlobs<T = unknown>(
  value: T,
  getJson: (ref: string) => Promise<unknown>,
  options: ResolvePayloadBlobsOptions = {},
): Promise<T> {
  const inlineMedia = options.inlineMedia === true;
  const cache = new Map<string, Promise<unknown>>();
  const activeRefs = new Set<string>();
  const ancestors = new Set<object>();

  const fetchBlob = (ref: string): Promise<unknown> => {
    let pending = cache.get(ref);
    if (!pending) {
      pending = getJson(ref);
      cache.set(ref, pending);
    }
    return pending;
  };

  const resolve = async (node: unknown): Promise<{ changed: boolean; value: unknown }> => {
    if (typeof node !== 'object' || node === null) return { changed: false, value: node };

    if (isEscapedPayloadObject(node)) {
      const inner = node.$m4trixEscaped;
      const out: Record<string, unknown> = {};
      for (const [key, entryValue] of Object.entries(inner)) {
        const entry = await resolve(entryValue);
        out[key] = entry.value;
      }
      return { changed: true, value: out };
    }

    if (isPayloadBlobRef(node)) {
      if (
        options.traceId !== undefined &&
        !isValidTraceBlobRef(node.$m4trixBlob, options.traceId)
      ) {
        throw new Error(
          `Refusing to resolve blob ref "${node.$m4trixBlob}" outside trace "${options.traceId}"`,
        );
      }

      const refHash = extractBlobHashFromRef(node.$m4trixBlob);
      if (refHash && node.sha256 !== refHash) {
        throw new Error(
          `Blob ref "${node.$m4trixBlob}" sha256 mismatch: expected "${refHash}", got "${node.sha256}"`,
        );
      }
      const expectedHash = refHash ?? (SHA256_HEX_RE.test(node.sha256) ? node.sha256 : undefined);

      if (node.kind === 'media') {
        if (!inlineMedia) return { changed: false, value: node };
        const media = await fetchBlob(node.$m4trixBlob);
        if (!isStoredMediaBlob(media)) {
          throw new Error(`Invalid media blob payload for ref "${node.$m4trixBlob}"`);
        }
        if (expectedHash) {
          if (media.sha256 !== expectedHash) {
            throw new Error(
              `Media blob "${node.$m4trixBlob}" sha256 mismatch: expected "${expectedHash}", got "${media.sha256}"`,
            );
          }
          const actualHash = hashBase64Media(media.data);
          if (actualHash !== expectedHash) {
            throw new Error(
              `Media blob "${node.$m4trixBlob}" content hash mismatch: expected "${expectedHash}", got "${actualHash}"`,
            );
          }
        }
        return { changed: true, value: media };
      }

      if (activeRefs.has(node.$m4trixBlob)) {
        return { changed: false, value: node };
      }

      activeRefs.add(node.$m4trixBlob);
      try {
        const loaded = await fetchBlob(node.$m4trixBlob);
        if (expectedHash) {
          const actualHash = hashCanonicalPayload(loaded);
          if (actualHash !== expectedHash) {
            throw new Error(
              `Part blob "${node.$m4trixBlob}" content hash mismatch: expected "${expectedHash}", got "${actualHash}"`,
            );
          }
        }
        const nested = await resolve(loaded);
        return { changed: true, value: nested.value };
      } finally {
        activeRefs.delete(node.$m4trixBlob);
      }
    }

    if (ancestors.has(node)) return { changed: false, value: node };

    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        let changed = false;
        const out = new Array<unknown>(node.length);
        for (let i = 0; i < node.length; i++) {
          const item = await resolve(node[i]);
          out[i] = item.value;
          if (item.changed) changed = true;
        }
        return changed ? { changed: true, value: out } : { changed: false, value: node };
      }

      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, entryValue] of Object.entries(node as Record<string, unknown>)) {
        const entry = await resolve(entryValue);
        out[key] = entry.value;
        if (entry.changed) changed = true;
      }
      return changed ? { changed: true, value: out } : { changed: false, value: node };
    } finally {
      ancestors.delete(node);
    }
  };

  const result = await resolve(value);
  return result.value as T;
}

type DecodedMedia = {
  data: string;
  bytes: number;
  sha256: string;
};

async function tryExtractAnthropicBlock(
  record: Record<string, unknown>,
  storeMedia: (mediaType: string, decoded: DecodedMedia) => Promise<PayloadBlobRef>,
  walkSibling: (value: unknown) => Promise<{ changed: boolean; value: unknown }>,
): Promise<Record<string, unknown> | undefined> {
  if (record.type !== 'image' && record.type !== 'document') return undefined;
  const source = record.source;
  if (!isRecord(source) || source.type !== 'base64') return undefined;
  if (typeof source.media_type !== 'string' || !isSupportedMediaType(source.media_type)) {
    return undefined;
  }
  if (typeof source.data !== 'string') return undefined;
  const decoded = decodeBase64(source.data);
  if (!decoded) return undefined;

  const ref = await storeMedia(source.media_type, decoded);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = key === 'source' ? ref : (await walkSibling(value)).value;
  }
  return out;
}

async function tryExtractBedrockBlock(
  record: Record<string, unknown>,
  storeMedia: (mediaType: string, decoded: DecodedMedia) => Promise<PayloadBlobRef>,
  walkSibling: (value: unknown) => Promise<{ changed: boolean; value: unknown }>,
): Promise<Record<string, unknown> | undefined> {
  const extractedBlocks = new Map<string, Record<string, unknown>>();

  for (const blockKey of ['image', 'document'] as const) {
    const candidate = record[blockKey];
    if (!isRecord(candidate)) continue;
    if (typeof candidate.format !== 'string' || !isRecord(candidate.source)) continue;
    const mediaType = bedrockFormatToMediaType(blockKey, candidate.format);
    if (!mediaType || !isSupportedMediaType(mediaType)) continue;

    const decoded = decodeBedrockBytes(candidate.source.bytes);
    if (!decoded) continue;

    const ref = await storeMedia(mediaType, decoded);
    const nextBlock: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(candidate)) {
      nextBlock[key] = key === 'source' ? ref : (await walkSibling(value)).value;
    }
    extractedBlocks.set(blockKey, nextBlock);
  }

  if (extractedBlocks.size === 0) return undefined;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = extractedBlocks.get(key) ?? (await walkSibling(value)).value;
  }
  return out;
}

function parseMediaDataUrl(
  value: string,
): { mediaType: string; decoded: DecodedMedia } | undefined {
  if (value.length < 15 || value.slice(0, 5).toLowerCase() !== 'data:') return undefined;
  const match = DATA_URL_RE.exec(value);
  if (!match) return undefined;
  const mediaType = match[1].toLowerCase();
  if (!isSupportedMediaType(mediaType)) return undefined;
  const decoded = decodeBase64(match[2]);
  if (!decoded) return undefined;
  return { mediaType, decoded };
}

function decodeBase64(raw: string): DecodedMedia | undefined {
  const data = raw.replace(/\s+/g, '');
  if (data.length === 0) return undefined;
  const buf = Buffer.from(data, 'base64');
  if (buf.byteLength === 0) return undefined;
  return {
    data,
    bytes: buf.byteLength,
    sha256: sha256Hex(buf),
  };
}

function decodeBedrockBytes(bytes: unknown): DecodedMedia | undefined {
  if (bytes instanceof Uint8Array) {
    if (bytes.byteLength === 0) return undefined;
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      data: buf.toString('base64'),
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
    };
  }
  if (typeof bytes === 'string') {
    return decodeBase64(bytes);
  }
  if (
    isRecord(bytes) &&
    bytes.type === 'Buffer' &&
    Array.isArray(bytes.data) &&
    bytes.data.length > 0 &&
    bytes.data.every((item) => typeof item === 'number')
  ) {
    const buf = Buffer.from(bytes.data);
    return {
      data: buf.toString('base64'),
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
    };
  }
  return undefined;
}

function bedrockFormatToMediaType(kind: 'image' | 'document', format: string): string | undefined {
  const normalized = format.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.includes('/')) return normalized;
  if (kind === 'image') {
    return normalized === 'jpg' ? 'image/jpeg' : `image/${normalized}`;
  }
  return normalized === 'pdf' ? 'application/pdf' : undefined;
}

function isSupportedMediaType(mediaType: string): boolean {
  const normalized = mediaType.trim().toLowerCase();
  return normalized === 'application/pdf' || normalized.startsWith('image/');
}

function isObjectCandidate(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof Error || value instanceof Uint8Array) return false;
  if (isPayloadBlobRef(value) || isTruncatedPayload(value)) return false;
  return true;
}

function isDedupeContainerValue(key: string, value: unknown): boolean {
  if (typeof value === 'string') return key === 'system';
  if (typeof value !== 'object' || value === null) return false;
  if (value instanceof Date || value instanceof Error || value instanceof Uint8Array) return false;
  if (isPayloadBlobRef(value) || isTruncatedPayload(value)) return false;
  return true;
}

function looksLikeMessageObject(value: unknown): boolean {
  const candidate = unwrapToJson(value);
  if (!isRecord(candidate)) return false;
  if (isPayloadBlobRef(candidate) || isTruncatedPayload(candidate)) return false;

  // LangChain Serializable message: `{ lc: 1, type: 'constructor', id: [..., 'messages', ...], kwargs: {...} }`
  if (
    candidate.lc === 1 &&
    Array.isArray(candidate.id) &&
    candidate.id.some((segment) => segment === 'messages') &&
    isRecord(candidate.kwargs)
  ) {
    return true;
  }

  // OpenAI / Anthropic / Bedrock / Gemini message shape
  if (
    typeof candidate.role === 'string' &&
    MESSAGE_ROLES.has(candidate.role.toLowerCase()) &&
    ('content' in candidate || 'tool_calls' in candidate || 'parts' in candidate)
  ) {
    return true;
  }

  // Typed message block (`{ type: 'human' | 'ai' | 'system' | 'tool', content: ... }`)
  if (
    typeof candidate.type === 'string' &&
    MESSAGE_TYPES.has(candidate.type.toLowerCase()) &&
    ('content' in candidate || 'data' in candidate)
  ) {
    return true;
  }

  return false;
}

function unwrapToJson(value: unknown): unknown {
  if (
    typeof value !== 'object' ||
    value === null ||
    value instanceof Date ||
    value instanceof Error ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson !== 'function') return value;
  try {
    return (maybeToJson as () => unknown).call(value);
  } catch {
    return value;
  }
}

/** Deterministic, JSON-safe serialization with sorted object keys for content-addressing. */
function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();

  const serialize = (current: unknown): string | undefined => {
    if (current === null) return 'null';
    switch (typeof current) {
      case 'boolean':
        return current ? 'true' : 'false';
      case 'number':
        return Number.isFinite(current) ? String(current) : 'null';
      case 'string':
        return JSON.stringify(current);
      case 'bigint':
        return JSON.stringify(current.toString());
      case 'undefined':
      case 'function':
      case 'symbol':
        return undefined;
      default:
        break;
    }

    if (current instanceof Date) {
      return JSON.stringify(current);
    }
    if (current instanceof Error) {
      return serialize({ message: current.message, name: current.name, stack: current.stack });
    }
    if (ancestors.has(current as object)) {
      return '"[Circular]"';
    }

    const unwrapped = unwrapToJson(current);
    if (unwrapped !== current) {
      ancestors.add(current as object);
      try {
        return serialize(unwrapped);
      } finally {
        ancestors.delete(current as object);
      }
    }

    ancestors.add(current as object);
    try {
      if (Array.isArray(current)) {
        const items = current.map((item) => serialize(item) ?? 'null');
        return `[${items.join(',')}]`;
      }

      const record = current as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      const entries: string[] = [];
      for (const key of keys) {
        const encoded = serialize(record[key]);
        if (encoded !== undefined) {
          entries.push(`${JSON.stringify(key)}:${encoded}`);
        }
      }
      return `{${entries.join(',')}}`;
    } finally {
      ancestors.delete(current as object);
    }
  };

  return serialize(value) ?? 'null';
}

function blobPath(traceId: string, sha256: string): string {
  return `traces/${traceId}/payloads/_blobs/${sha256}.json`;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isSafeTraceId(traceId: string): boolean {
  return (
    traceId.length > 0 &&
    traceId !== '.' &&
    traceId !== '..' &&
    !traceId.includes('/') &&
    !traceId.includes('\\') &&
    !traceId.includes('..')
  );
}

function hasReservedBlobMarker(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record);
  return keys.includes(BLOB_MARKER_KEY) || keys.includes(ESCAPED_MARKER_KEY);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
