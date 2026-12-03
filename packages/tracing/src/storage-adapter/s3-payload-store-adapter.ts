import { isAbsolute, normalize, sep } from 'node:path';
import {
  GetObjectCommand,
  GetObjectTaggingCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  type S3ClientConfig,
  type Tag,
} from '@aws-sdk/client-s3';
import type { PayloadStoreAdapter } from '../types.js';

export const S3_KEEP_TAG_KEY = 'm4trix-keep';
const DEFAULT_KEEP_TAGGING = `${S3_KEEP_TAG_KEY}=false`;

export type S3PayloadStoreAdapterOptions = {
  bucket: string;
  prefix?: string;
  region?: string;
  endpoint?: string;
  /**
   * Address buckets as `<endpoint>/<bucket>` instead of `<bucket>.<endpoint>`. Defaults to true
   * when a custom endpoint is set (LocalStack, MinIO, ...), false against AWS itself.
   */
  forcePathStyle?: boolean;
  client?: S3Client;
};

export class S3PayloadStoreAdapter implements PayloadStoreAdapter {
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly client: S3Client;

  constructor(options: S3PayloadStoreAdapterOptions) {
    this.bucket = options.bucket;
    this.prefix = normalizePrefix(options.prefix ?? process.env.TRACE_S3_PREFIX ?? '');
    const endpoint =
      options.endpoint ||
      process.env.AWS_ENDPOINT_URL_S3 ||
      process.env.AWS_ENDPOINT_URL ||
      undefined;
    this.client =
      options.client ??
      new S3Client({
        region: options.region ?? process.env.AWS_REGION,
        endpoint,
        forcePathStyle: options.forcePathStyle ?? endpoint !== undefined,
      } satisfies S3ClientConfig);
  }

  async putJson(path: string, value: unknown): Promise<string> {
    const { ref, key } = this.resolvePath(path, 'relative path');
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: `${JSON.stringify(value, null, 2)}\n`,
        ContentType: 'application/json',
        Tagging: DEFAULT_KEEP_TAGGING,
      }),
    );
    return ref;
  }

  async getJson<T = unknown>(ref: string): Promise<T> {
    const { key } = this.resolvePath(ref, 'relative ref');
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
    const body = await response.Body?.transformToString('utf-8');
    if (!body) throw new Error(`Empty payload for ref "${ref}"`);
    return JSON.parse(body) as T;
  }

  async putStream(
    path: string,
    body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  ): Promise<string> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of body) {
      chunks.push(chunk);
    }

    const { ref, key } = this.resolvePath(path, 'relative path');
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: Buffer.concat(chunks),
        ContentType: 'application/octet-stream',
        Tagging: DEFAULT_KEEP_TAGGING,
      }),
    );
    return ref;
  }

  async getStream(ref: string): Promise<ReadableStream<Uint8Array>> {
    const { key } = this.resolvePath(ref, 'relative ref');
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
    const bytes = await response.Body?.transformToByteArray();
    if (!bytes) throw new Error(`Empty stream payload for ref "${ref}"`);

    return new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }

  async setKeepTag(ref: string, keep: boolean): Promise<void> {
    const { key } = this.resolvePath(ref, 'relative ref');
    let existingTags: Tag[] = [];
    try {
      const response = await this.client.send(
        new GetObjectTaggingCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      existingTags = response.TagSet ?? [];
    } catch (error) {
      if (!isNoSuchTagSetError(error)) throw error;
    }

    const preserved = existingTags.filter(
      (tag): tag is { Key: string; Value: string } =>
        typeof tag.Key === 'string' && typeof tag.Value === 'string' && tag.Key !== S3_KEEP_TAG_KEY,
    );

    await this.client.send(
      new PutObjectTaggingCommand({
        Bucket: this.bucket,
        Key: key,
        Tagging: {
          TagSet: [...preserved, { Key: S3_KEEP_TAG_KEY, Value: keep ? 'true' : 'false' }],
        },
      }),
    );
  }

  private resolvePath(path: string, label: string): { ref: string; key: string } {
    if (!path || isAbsolute(path)) {
      throw new Error(`Expected ${label} inside the configured root.`);
    }

    const normalized = normalize(path);
    if (normalized === '.' || normalized === '..' || normalized.startsWith(`..${sep}`)) {
      throw new Error(`Expected ${label} inside the configured root.`);
    }

    const ref = normalizeRef(normalized);
    const key = this.prefix ? `${this.prefix}${ref}` : ref;
    return { ref, key };
  }
}

function isNoSuchTagSetError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'NoSuchTagSet') return true;
  return (error as { Code?: unknown }).Code === 'NoSuchTagSet';
}

function normalizePrefix(prefix: string): string {
  if (!prefix) return '';
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

function normalizeRef(path: string): string {
  return path.split(/[/]+/).join('/');
}

export function resolveS3PayloadStoreOptionsFromEnv(
  overrides: Partial<S3PayloadStoreAdapterOptions> = {},
): S3PayloadStoreAdapterOptions {
  const bucket = overrides.bucket ?? process.env.TRACE_S3_BUCKET;
  if (!bucket) {
    throw new Error('TRACE_S3_BUCKET is required for S3PayloadStoreAdapter');
  }

  return {
    bucket,
    prefix: overrides.prefix ?? process.env.TRACE_S3_PREFIX,
    region: overrides.region ?? process.env.AWS_REGION,
    endpoint: overrides.endpoint ?? process.env.AWS_ENDPOINT_URL,
    forcePathStyle: overrides.forcePathStyle ?? parseBoolean(process.env.TRACE_S3_FORCE_PATH_STYLE),
    client: overrides.client,
  };
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (!value) return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`TRACE_S3_FORCE_PATH_STYLE must be "true" or "false", got "${value}"`);
}
