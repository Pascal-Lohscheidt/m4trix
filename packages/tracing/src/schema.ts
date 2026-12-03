import type { Trace, TraceRun } from './types.js';

declare const __M4TRIX_TRACING_VERSION__: string | undefined;

/** Schema version written to `Trace` and `TraceRun` records by this release. */
export const CURRENT_SCHEMA_VERSION = 1 as const;

/** Schema version written to `.shipper/state.json` by this release. */
export const CURRENT_SHIPPER_STATE_VERSION = 1 as const;

/** Package version baked in at build time; `'0.0.0-dev'` when running straight from source. */
export const TRACING_PACKAGE_VERSION: string =
  typeof __M4TRIX_TRACING_VERSION__ === 'string' ? __M4TRIX_TRACING_VERSION__ : '0.0.0-dev';

/** Identifier stamped onto newly recorded traces and runs (`writer`), for debugging only. */
export const TRACING_WRITER = `@m4trix/tracing@${TRACING_PACKAGE_VERSION}`;

export type SchemaVersion = typeof CURRENT_SCHEMA_VERSION;
export type SchemaKind = 'trace' | 'run' | 'shipper-state';

export type SchemaUpcaster = (record: Record<string, unknown>) => Record<string, unknown>;

export type SchemaUpcastResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: UnsupportedSchemaVersionError };

export class UnsupportedSchemaVersionError extends Error {
  readonly kind: SchemaKind;
  readonly foundVersion: number | undefined;
  readonly maxSupportedVersion: number;
  readonly recordId: string | undefined;

  constructor(options: {
    kind: SchemaKind;
    foundVersion: number | undefined;
    maxSupportedVersion: number;
    recordId?: string;
    message?: string;
  }) {
    const label = options.recordId ? `${options.kind} "${options.recordId}"` : options.kind;
    const found =
      options.foundVersion === undefined ? 'missing/invalid' : String(options.foundVersion);
    const defaultMessage =
      options.kind === 'shipper-state'
        ? `Unsupported shipper state schemaVersion ${found} (max supported: ${options.maxSupportedVersion}). State was written by a newer sidecar; drain with --once using the newer sidecar before rolling back.`
        : `Unsupported ${label} schemaVersion ${found} (max supported: ${options.maxSupportedVersion}). Upgrade @m4trix/tracing to read it.`;
    super(options.message ?? defaultMessage);
    this.name = 'UnsupportedSchemaVersionError';
    this.kind = options.kind;
    this.foundVersion = options.foundVersion;
    this.maxSupportedVersion = options.maxSupportedVersion;
    this.recordId = options.recordId;
  }
}

export function isUnsupportedSchemaVersionError(
  error: unknown,
): error is UnsupportedSchemaVersionError {
  return (
    error instanceof UnsupportedSchemaVersionError ||
    (error instanceof Error && error.name === 'UnsupportedSchemaVersionError')
  );
}

/**
 * Pure step-by-step upcasters for `Trace` records (`v1 -> v2`, `v2 -> v3`, ...).
 * Stored traces remain immutable facts in the version they were written in; readers project older
 * versions forward in memory to `CURRENT_SCHEMA_VERSION`.
 */
export const TRACE_UPCASTERS: Readonly<Record<number, SchemaUpcaster>> = {
  // 1: (v1) => ({ ...v1, schemaVersion: 2, /* moved or transformed fields */ }),
};

/** Pure step-by-step upcasters for `TraceRun` records (`v1 -> v2`, `v2 -> v3`, ...). */
export const RUN_UPCASTERS: Readonly<Record<number, SchemaUpcaster>> = {
  // 1: (v1) => ({ ...v1, schemaVersion: 2, /* moved or transformed fields */ }),
};

export type UpcastChainOptions = {
  kind: SchemaKind;
  currentVersion: number;
  upcasters: Readonly<Record<number, SchemaUpcaster>>;
  recordId?: string;
  /** Version assumed when `schemaVersion` is omitted (e.g. legacy `.shipper/state.json`). */
  defaultVersion?: number;
};

/**
 * Validates `schemaVersion` on a stored record and applies pure `v -> v + 1` upcasters in order
 * until it reaches `currentVersion`. Never mutates the input object.
 */
export function runUpcastChain<T>(
  raw: unknown,
  options: UpcastChainOptions,
): SchemaUpcastResult<T> {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      error: new UnsupportedSchemaVersionError({
        kind: options.kind,
        foundVersion: undefined,
        maxSupportedVersion: options.currentVersion,
        recordId: options.recordId,
      }),
    };
  }

  const rawVersion = raw.schemaVersion;
  let version: number;
  if (rawVersion === undefined && options.defaultVersion !== undefined) {
    version = options.defaultVersion;
  } else if (typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion >= 1) {
    version = rawVersion;
  } else {
    return {
      ok: false,
      error: new UnsupportedSchemaVersionError({
        kind: options.kind,
        foundVersion: typeof rawVersion === 'number' ? rawVersion : undefined,
        maxSupportedVersion: options.currentVersion,
        recordId: options.recordId,
      }),
    };
  }

  if (version > options.currentVersion) {
    return {
      ok: false,
      error: new UnsupportedSchemaVersionError({
        kind: options.kind,
        foundVersion: version,
        maxSupportedVersion: options.currentVersion,
        recordId: options.recordId,
      }),
    };
  }

  let current: Record<string, unknown> = raw;
  for (let v = version; v < options.currentVersion; v++) {
    const upcast = options.upcasters[v];
    if (!upcast) {
      return {
        ok: false,
        error: new UnsupportedSchemaVersionError({
          kind: options.kind,
          foundVersion: version,
          maxSupportedVersion: options.currentVersion,
          recordId: options.recordId,
          message: `Missing upcaster for ${options.kind} schemaVersion ${v} -> ${v + 1}`,
        }),
      };
    }
    current = upcast({ ...current });
  }

  return { ok: true, value: current as T };
}

export function tryUpcastTrace(raw: unknown, recordId?: string): SchemaUpcastResult<Trace> {
  return runUpcastChain<Trace>(raw, {
    kind: 'trace',
    currentVersion: CURRENT_SCHEMA_VERSION,
    upcasters: TRACE_UPCASTERS,
    recordId: recordId ?? readId(raw, 'traceId'),
  });
}

export function upcastTrace(raw: unknown, recordId?: string): Trace {
  const result = tryUpcastTrace(raw, recordId);
  if (!result.ok) throw result.error;
  return result.value;
}

export function tryUpcastRun(raw: unknown, recordId?: string): SchemaUpcastResult<TraceRun> {
  return runUpcastChain<TraceRun>(raw, {
    kind: 'run',
    currentVersion: CURRENT_SCHEMA_VERSION,
    upcasters: RUN_UPCASTERS,
    recordId: recordId ?? readId(raw, 'runId'),
  });
}

export function upcastRun(raw: unknown, recordId?: string): TraceRun {
  const result = tryUpcastRun(raw, recordId);
  if (!result.ok) throw result.error;
  return result.value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readId(raw: unknown, field: string): string | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const value = raw[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
