/**
 * DynamoDB single-table layout for trace structure storage.
 *
 * Table (name from `TRACE_DYNAMO_TABLE` or options):
 * - pk (S): traceId
 * - sk (S): `TRACE` | `RUN#<runId>`
 *
 * GSI `byStartTime` (name configurable, default `byStartTime`):
 * - listPk (S): `PROJECT#_all` on trace items, or `PROJECT#_all#<n>` when `listShards` > 1 spreads
 *   trace writes over n partitions (reads query every shard plus the unsharded key and merge)
 * - listSk (S): trace.startTime (ISO-8601)
 *
 * Optional GSI for per-project listing (set `projectIndexName`):
 * - projectPk (S): `PROJECT#<projectId>`, written on every trace item that has a project
 * - listSk (S): trace.startTime
 *
 * Trace items store the `Trace` document under attribute `trace`.
 * Run items store the `TraceRun` document under attribute `run`.
 *
 * Annotations live in a separate top-level `annotation` attribute next to `trace` / `run`, with an
 * `annotationVersion` counter. Ingest upserts only SET `trace` / `run`, so re-shipping a trace
 * never touches review annotations; patches are version-checked to avoid lost updates. Items
 * written before this layout kept the annotation inside `trace` / `run`; reads fall back to it and
 * the next patch moves it out.
 */
import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  type QueryCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { isPlainObject, mergeTraceAnnotation } from '../annotation-merge.js';
import {
  ensureBuiltInTagGroups,
  matchesLabelFilter,
  readLabels,
  validateTagGroupsConfig,
} from '../labels.js';
import { extractRecordTimeAnnotation, mergeRecordTimeLabelsIfAbsent } from '../record-labels.js';
import {
  CURRENT_SCHEMA_VERSION,
  type SchemaUpcastResult,
  tryUpcastRun,
  tryUpcastTrace,
  UnsupportedSchemaVersionError,
} from '../schema.js';
import type {
  ListTracesQuery,
  ListTracesResult,
  PatchRunAnnotationInput,
  PatchTraceAnnotationInput,
  ProjectTagGroupsConfig,
  StructureStoreAdapter,
  Trace,
  TraceAnnotation,
  TraceRecord,
  TraceRun,
} from '../types.js';

export type DynamoStructureStoreAdapterOptions = {
  tableName: string;
  region?: string;
  endpoint?: string;
  startTimeIndexName?: string;
  client?: DynamoDBDocumentClient;
  /** Max run writes in flight per batch (default 16). */
  maxConcurrentWrites?: number;
  /**
   * Spread trace items over this many `byStartTime` partitions (default 1) to avoid a hot key at
   * high trace volume. Listing then queries every shard and merges, newest first.
   */
  listShards?: number;
  /** GSI on `projectPk` + `listSk`; when set, `projectId` queries use it instead of a filter. */
  projectIndexName?: string;
  /**
   * Expire items this many seconds after their trace or run started. Writes the epoch-seconds
   * attribute `ttlAttribute` (default `expiresAt`); enable DynamoDB TTL on it for deletion.
   */
  ttlSeconds?: number;
  ttlAttribute?: string;
  /** Called when `listTraces` skips a trace written with an unsupported schemaVersion. */
  onIncompatibleItem?: (error: UnsupportedSchemaVersionError) => void;
};

const TRACE_SK = 'TRACE';
const TAG_GROUPS_SK = 'CONFIG#TAG_GROUPS';
const DEFAULT_TTL_ATTRIBUTE = 'expiresAt';
const LIST_PK_ALL = 'PROJECT#_all';
const DEFAULT_MAX_CONCURRENT_WRITES = 16;
const MAX_ANNOTATION_ATTEMPTS = 5;
const MAX_POST_READ_FILTER_PAGES = 20;

type Item = Record<string, unknown>;
type RecordAttribute = 'trace' | 'run';

/** One index partition that `listTraces` reads from. */
type ListSource = {
  indexName: string;
  partitionAttribute: 'listPk' | 'projectPk';
  partitionKey: string;
};

/** Per list partition: the key to resume after, or `null` once that partition is exhausted. */
type ListCursor = Record<string, Item | null>;

export class DynamoStructureStoreAdapter implements StructureStoreAdapter {
  private readonly tableName: string;
  private readonly startTimeIndexName: string;
  private readonly maxConcurrentWrites: number;
  private readonly listShards: number;
  private readonly projectIndexName: string | undefined;
  private readonly ttl: { seconds: number; attribute: string } | undefined;
  private readonly onIncompatibleItem: ((error: UnsupportedSchemaVersionError) => void) | undefined;
  private readonly client: DynamoDBDocumentClient;

  constructor(options: DynamoStructureStoreAdapterOptions) {
    this.tableName = options.tableName;
    this.startTimeIndexName = options.startTimeIndexName ?? 'byStartTime';
    this.maxConcurrentWrites = Math.max(
      1,
      options.maxConcurrentWrites ?? DEFAULT_MAX_CONCURRENT_WRITES,
    );
    this.listShards = Math.max(1, Math.floor(options.listShards ?? 1));
    this.projectIndexName = options.projectIndexName;
    this.ttl =
      options.ttlSeconds !== undefined
        ? { seconds: options.ttlSeconds, attribute: options.ttlAttribute ?? 'expiresAt' }
        : undefined;
    this.onIncompatibleItem = options.onIncompatibleItem;
    this.client =
      options.client ??
      DynamoDBDocumentClient.from(
        new DynamoDBClient({
          region: options.region ?? process.env.AWS_REGION,
          endpoint: options.endpoint ?? process.env.AWS_ENDPOINT_URL,
        } satisfies DynamoDBClientConfig),
        { marshallOptions: { removeUndefinedValues: true } },
      );
  }

  async upsertTrace(trace: Trace): Promise<void> {
    const { annotation, keep, ...record } = trace;
    const extra: Item = {
      listPk: this.listKeyFor(trace.traceId),
      listSk: trace.startTime,
      ...(trace.projectId ? { projectPk: projectKey(trace.projectId) } : {}),
    };

    if (keep === true) {
      extra.keep = true;
      await this.upsertRecord(
        { pk: trace.traceId, sk: TRACE_SK },
        'trace',
        record,
        annotation,
        extra,
        { removeAttributes: this.ttl ? [this.ttl.attribute] : undefined },
      );
      return;
    }

    await this.upsertRecord(
      { pk: trace.traceId, sk: TRACE_SK },
      'trace',
      record,
      annotation,
      extra,
      { ttl: this.ttlEntry(trace.startTime) },
    );
  }

  async upsertRun(run: TraceRun): Promise<void> {
    await this.upsertRunBatch([run]);
  }

  async upsertRunBatch(runs: TraceRun[]): Promise<void> {
    await forEachConcurrently(runs, this.maxConcurrentWrites, async (run) => {
      const { annotation, ...record } = run;
      await this.upsertRecord(
        { pk: run.traceId, sk: runSk(run.runId) },
        'run',
        record,
        annotation,
        {},
        { ttl: this.ttlEntry(run.startTime) },
      );
    });
  }

  async getTrace(traceId: string): Promise<TraceRecord | null> {
    const items: Item[] = [];
    let exclusiveStartKey: Item | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': traceId },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      items.push(...(page.Items ?? []));
      exclusiveStartKey = page.LastEvaluatedKey;
    } while (exclusiveStartKey);

    let trace: Trace | undefined;
    const runs: TraceRun[] = [];
    for (const item of items) {
      if (item.sk === TRACE_SK && item.trace) {
        trace = readRecord<Trace>(item, 'trace');
      } else if (typeof item.sk === 'string' && item.sk.startsWith('RUN#') && item.run) {
        runs.push(readRecord<TraceRun>(item, 'run'));
      }
    }

    if (!trace) return null;
    return { trace, runs };
  }

  async listTraces(query: ListTracesQuery = {}): Promise<ListTracesResult> {
    const cursor = decodeCursor(query.cursor, this.listSources(query));
    const sources = this.listSources(query).filter(
      (source) => cursor[source.partitionKey] !== null,
    );
    const hasPostReadFilters =
      query.labels !== undefined ||
      query.hasTruncatedPayloads !== undefined ||
      query.keep !== undefined;
    const pageBudget = hasPostReadFilters ? { remaining: MAX_POST_READ_FILTER_PAGES } : undefined;
    const streams = sources.map(
      (source) =>
        new ListStream(
          this.client,
          this.listQuery(source, query),
          ['pk', 'sk', source.partitionAttribute, 'listSk'],
          cursor[source.partitionKey] ?? undefined,
          pageBudget,
        ),
    );

    const limit = query.limit && query.limit > 0 ? query.limit : undefined;
    const traces: Trace[] = [];
    let skippedIncompatibleCount = 0;
    while (limit === undefined || traces.length < limit) {
      const remaining = limit === undefined ? undefined : limit - traces.length;
      const heads = await Promise.all(streams.map((stream) => stream.peek(remaining)));
      if (
        pageBudget &&
        streams.some((stream, index) => heads[index] === undefined && !stream.done)
      ) {
        break;
      }
      let newest: number | undefined;
      heads.forEach((head, index) => {
        if (!head) return;
        if (newest === undefined || String(head.listSk) > String(heads[newest]?.listSk)) {
          newest = index;
        }
      });
      if (newest === undefined) break;
      const result = tryReadRecord<Trace>(streams[newest].take(), 'trace');
      if (!result.ok) {
        skippedIncompatibleCount += 1;
        this.onIncompatibleItem?.(result.error);
        continue;
      }
      if (!matchesPostReadQuery(result.value, query)) {
        continue;
      }
      traces.push(result.value);
    }

    const skipped = skippedIncompatibleCount > 0 ? { skippedIncompatibleCount } : {};
    if (streams.every((stream) => stream.done)) return { traces, ...skipped };

    // Partitions finished on an earlier page stay finished; others resume after what was returned.
    const next: ListCursor = { ...cursor };
    sources.forEach((source, index) => {
      const stream = streams[index];
      const resumeKey = stream.resumeKey;
      if (stream.done) next[source.partitionKey] = null;
      else if (resumeKey) next[source.partitionKey] = resumeKey;
    });
    return { traces, nextCursor: encodeCursor(next), ...skipped };
  }

  async patchTraceAnnotation(input: PatchTraceAnnotationInput): Promise<Trace | null> {
    return this.patchAnnotation<Trace>({ pk: input.traceId, sk: TRACE_SK }, 'trace', input);
  }

  async patchRunAnnotation(input: PatchRunAnnotationInput): Promise<TraceRun | null> {
    return this.patchAnnotation<TraceRun>(
      { pk: input.traceId, sk: runSk(input.runId) },
      'run',
      input,
    );
  }

  async getProjectTagGroups(projectId: string): Promise<ProjectTagGroupsConfig | null> {
    const { Item: item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: projectKey(projectId), sk: TAG_GROUPS_SK },
      }),
    );
    if (!item?.tagGroups || typeof item.tagGroups !== 'object') return null;
    const stored = item.tagGroups as ProjectTagGroupsConfig;
    return {
      ...stored,
      schemaVersion: 1,
      projectId: stored.projectId || projectId,
      groups: ensureBuiltInTagGroups(stored.groups),
    };
  }

  async putProjectTagGroups(config: ProjectTagGroupsConfig): Promise<ProjectTagGroupsConfig> {
    const validated = validateStoredTagGroupsConfig(config);
    const expression = new ExpressionBuilder();
    const condition =
      validated.version <= 1
        ? `attribute_not_exists(${expression.name('pk')})`
        : `${expression.name('tagGroups')}.${expression.name('version')} = ${expression.value(validated.version - 1)}`;

    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: projectKey(validated.projectId),
            sk: TAG_GROUPS_SK,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            tagGroups: validated,
          },
          ConditionExpression: condition,
          ...expression.attributes(),
        }),
      );
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        throw new Error(
          `Project tag groups update conflict for "${validated.projectId}": expected version ${validated.version - 1} before writing version ${validated.version}`,
        );
      }
      throw error;
    }
    return validated;
  }

  async setTraceKeep(input: { traceId: string; keep: boolean }): Promise<Trace | null> {
    const items: Item[] = [];
    let exclusiveStartKey: Item | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': input.traceId },
          ConsistentRead: true,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      items.push(...(page.Items ?? []));
      exclusiveStartKey = page.LastEvaluatedKey;
    } while (exclusiveStartKey);

    let traceItem: Item | undefined;
    const runItems: Item[] = [];
    for (const item of items) {
      if (item.sk === TRACE_SK && item.trace) {
        traceItem = item;
      } else if (typeof item.sk === 'string' && item.sk.startsWith('RUN#') && item.run) {
        runItems.push(item);
      }
    }

    if (!traceItem) return null;
    // Fail early on incompatible schema versions before modifying any item.
    readRecord<Trace>(traceItem, 'trace');

    await forEachConcurrently(runItems, this.maxConcurrentWrites, async (runItem) => {
      await this.updateItemKeep(runItem, 'run', input.keep);
    });

    const updatedTrace = await this.updateItemKeep(traceItem, 'trace', input.keep);
    return updatedTrace ? readRecord<Trace>(updatedTrace, 'trace') : null;
  }

  private async updateItemKeep(
    item: Item,
    attribute: RecordAttribute,
    keep: boolean,
  ): Promise<Item | undefined> {
    const expression = new ExpressionBuilder();
    const ttlAttribute = this.ttl?.attribute ?? DEFAULT_TTL_ATTRIBUTE;
    const keepName = expression.name('keep');
    const setClauses: string[] = [];
    const removeClauses: string[] = [];

    if (keep) {
      setClauses.push(`${keepName} = ${expression.value(true)}`);
      removeClauses.push(expression.name(ttlAttribute));
    } else {
      removeClauses.push(keepName);
      if (attribute === 'trace') {
        removeClauses.push(`${expression.name('trace')}.${keepName}`);
      }
      const recordDoc = item[attribute] as Item | undefined;
      const startTime = typeof recordDoc?.startTime === 'string' ? recordDoc.startTime : '';
      const expiry = this.expiry(startTime);
      if (ttlAttribute in expiry) {
        setClauses.push(
          `${expression.name(ttlAttribute)} = ${expression.value(expiry[ttlAttribute])}`,
        );
      }
    }

    const updateParts: string[] = [];
    if (setClauses.length > 0) updateParts.push(`SET ${setClauses.join(', ')}`);
    if (removeClauses.length > 0) updateParts.push(`REMOVE ${removeClauses.join(', ')}`);

    const schemaCondition = writableSchemaCondition(expression, attribute);
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: item.pk, sk: item.sk },
        UpdateExpression: updateParts.join(' '),
        ConditionExpression: `attribute_exists(${expression.name('pk')}) AND ${schemaCondition}`,
        ...(attribute === 'trace' ? { ReturnValues: 'ALL_NEW' as const } : {}),
        ...expression.attributes(),
      }),
    );
    return result.Attributes;
  }

  /** Expiry is counted from the start time, so re-shipping an item never extends its life. */
  private expiry(startTime: string): Item {
    const entry = this.ttlEntry(startTime);
    return entry ? { [entry.attribute]: entry.value } : {};
  }

  private ttlEntry(startTime: string): { attribute: string; value: number } | undefined {
    const startedAt = Date.parse(startTime);
    if (!this.ttl || Number.isNaN(startedAt)) return undefined;
    return {
      attribute: this.ttl.attribute,
      value: Math.floor(startedAt / 1000) + this.ttl.seconds,
    };
  }

  private listKeyFor(traceId: string): string {
    return this.listShards === 1
      ? LIST_PK_ALL
      : `${LIST_PK_ALL}#${shardOf(traceId, this.listShards)}`;
  }

  private listSources(query: ListTracesQuery): ListSource[] {
    if (query.projectId && this.projectIndexName) {
      return [
        {
          indexName: this.projectIndexName,
          partitionAttribute: 'projectPk',
          partitionKey: projectKey(query.projectId),
        },
      ];
    }

    // The unsharded key is always read so traces written before sharding stay listed.
    const keys = [LIST_PK_ALL];
    if (this.listShards > 1) {
      for (let shard = 0; shard < this.listShards; shard++) keys.push(`${LIST_PK_ALL}#${shard}`);
    }
    return keys.map((partitionKey) => ({
      indexName: this.startTimeIndexName,
      partitionAttribute: 'listPk',
      partitionKey,
    }));
  }

  private listQuery(source: ListSource, query: ListTracesQuery): QueryCommandInput {
    const expression = new ExpressionBuilder();
    const keyConditions = [
      `${expression.name(source.partitionAttribute)} = ${expression.value(source.partitionKey)}`,
    ];
    const filters: string[] = [];
    const traceField = (field: string): string =>
      `${expression.name('trace')}.${expression.name(field)}`;

    const after = query.startAfter ? expression.value(query.startAfter) : undefined;
    const before = query.startBefore ? expression.value(query.startBefore) : undefined;
    if (after && before) {
      // BETWEEN is inclusive; the filter keeps both bounds exclusive.
      keyConditions.push(`${expression.name('listSk')} BETWEEN ${after} AND ${before}`);
      filters.push(
        `${traceField('startTime')} > ${after}`,
        `${traceField('startTime')} < ${before}`,
      );
    } else if (after) {
      keyConditions.push(`${expression.name('listSk')} > ${after}`);
    } else if (before) {
      keyConditions.push(`${expression.name('listSk')} < ${before}`);
    }

    if (query.projectId && source.partitionAttribute !== 'projectPk') {
      filters.push(`${traceField('projectId')} = ${expression.value(query.projectId)}`);
    }
    if (query.status) {
      filters.push(`${traceField('status')} = ${expression.value(query.status)}`);
    }
    for (const field of ['sessionId', 'userId'] as const) {
      const value = query[field];
      if (value) filters.push(`${traceField(field)} = ${expression.value(value)}`);
    }
    for (const tag of query.tags ?? []) {
      filters.push(`contains(${traceField('tags')}, ${expression.value(tag)})`);
    }
    if (query.minLatencyMs !== undefined) {
      filters.push(`${traceField('latencyMs')} >= ${expression.value(query.minLatencyMs)}`);
    }
    if (query.minCostUsd !== undefined) {
      filters.push(`${traceField('costUsd')} >= ${expression.value(query.minCostUsd)}`);
    }

    return {
      TableName: this.tableName,
      IndexName: source.indexName,
      KeyConditionExpression: keyConditions.join(' AND '),
      ...(filters.length > 0 ? { FilterExpression: filters.join(' AND ') } : {}),
      ScanIndexForward: false,
      ...expression.attributes(),
    };
  }

  /** Writes the record document (and an explicit annotation, if given) without touching others. */
  private async upsertRecord(
    key: Item,
    attribute: RecordAttribute,
    record: Item,
    annotation: TraceAnnotation | undefined,
    extra: Item = {},
    options: {
      removeAttributes?: string[];
      ttl?: { attribute: string; value: number };
    } = {},
  ): Promise<void> {
    const recordId = `${String(key.pk)}/${String(key.sk)}`;
    const schemaError = (): UnsupportedSchemaVersionError =>
      new UnsupportedSchemaVersionError({
        kind: attribute,
        foundVersion: undefined,
        maxSupportedVersion: CURRENT_SCHEMA_VERSION,
        recordId,
        message: `Refusing to overwrite ${attribute} "${recordId}" stored with a schemaVersion newer than ${CURRENT_SCHEMA_VERSION}. Upgrade @m4trix/tracing to write it.`,
      });

    const seed = extractRecordTimeAnnotation(annotation);
    const directAnnotation = seed ? undefined : annotation;
    let attributes: Item | undefined;

    if (options.ttl) {
      const { attribute: ttlAttr, value: ttlValue } = options.ttl;
      let written = false;
      try {
        attributes = await this.sendUpsert(
          key,
          attribute,
          record,
          directAnnotation,
          seed,
          { ...extra, [ttlAttr]: ttlValue },
          options.removeAttributes ?? [],
          'unpinned',
        );
        written = true;
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
      }

      if (!written) {
        try {
          attributes = await this.sendUpsert(
            key,
            attribute,
            record,
            directAnnotation,
            seed,
            extra,
            [...(options.removeAttributes ?? []), ttlAttr],
            'pinned',
          );
        } catch (error) {
          if (isConditionalCheckFailed(error)) {
            throw schemaError();
          }
          throw error;
        }
      }
    } else {
      try {
        attributes = await this.sendUpsert(
          key,
          attribute,
          record,
          directAnnotation,
          seed,
          extra,
          options.removeAttributes ?? [],
        );
      } catch (error) {
        if (isConditionalCheckFailed(error)) {
          throw schemaError();
        }
        throw error;
      }
    }

    if (seed !== undefined) {
      const storedAnnotation = isPlainObject(attributes?.annotation)
        ? (attributes.annotation as TraceAnnotation)
        : undefined;
      if (mergeRecordTimeLabelsIfAbsent(storedAnnotation, seed).changed) {
        await this.seedMissingLabels(key, attribute, seed);
      }
    }
  }

  private async sendUpsert(
    key: Item,
    attribute: RecordAttribute,
    record: Item,
    directAnnotation: TraceAnnotation | undefined,
    seed: TraceAnnotation | undefined,
    extra: Item,
    removeAttributes: string[],
    keepCondition?: 'unpinned' | 'pinned',
  ): Promise<Item | undefined> {
    const expression = new ExpressionBuilder();
    const assignments = Object.entries({
      [attribute]: record,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      ...extra,
      ...(directAnnotation === undefined ? {} : { annotation: directAnnotation }),
    }).map(([name, value]) => `${expression.name(name)} = ${expression.value(value)}`);
    if (seed !== undefined) {
      const annotationName = expression.name('annotation');
      assignments.push(
        `${annotationName} = if_not_exists(${annotationName}, ${expression.value(seed)})`,
      );
    }
    const removeClauses = removeAttributes.map((name) => expression.name(name));
    const updateParts = [`SET ${assignments.join(', ')}`];
    if (removeClauses.length > 0) {
      updateParts.push(`REMOVE ${removeClauses.join(', ')}`);
    }

    const schemaCondition = writableSchemaCondition(expression, attribute);
    let condition = schemaCondition;
    if (keepCondition === 'unpinned') {
      const keepName = expression.name('keep');
      const keepTrue = expression.value(true);
      condition = `(${schemaCondition}) AND (attribute_not_exists(${keepName}) OR ${keepName} <> ${keepTrue})`;
    } else if (keepCondition === 'pinned') {
      const keepName = expression.name('keep');
      const keepTrue = expression.value(true);
      condition = `(${schemaCondition}) AND ${keepName} = ${keepTrue}`;
    }

    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key,
        UpdateExpression: updateParts.join(' '),
        ConditionExpression: condition,
        ...(seed !== undefined ? { ReturnValues: 'ALL_NEW' as const } : {}),
        ...expression.attributes(),
      }),
    );
    return result.Attributes;
  }

  /**
   * Fallback CAS merge for record-time tracer labels when the item already had a top-level
   * `annotation` missing one or more groups from `seed`.
   */
  private async seedMissingLabels(
    key: Item,
    attribute: RecordAttribute,
    seed: TraceAnnotation,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_ANNOTATION_ATTEMPTS; attempt++) {
      const { Item: item } = await this.client.send(
        new GetCommand({ TableName: this.tableName, Key: key, ConsistentRead: true }),
      );
      if (!item?.[attribute]) return;

      const current = readRecord<Trace | TraceRun>(item, attribute).annotation;
      const { annotation, changed } = mergeRecordTimeLabelsIfAbsent(current, seed);
      if (!changed) return;

      const version = typeof item.annotationVersion === 'number' ? item.annotationVersion : 0;
      const expression = new ExpressionBuilder();
      const annotationName = expression.name('annotation');
      const versionName = expression.name('annotationVersion');
      const set = [
        `${versionName} = ${expression.value(version + 1)}`,
        `${annotationName} = ${expression.value(annotation)}`,
      ];
      const remove = [`${expression.name(attribute)}.${annotationName}`];
      const versionCondition =
        version === 0
          ? `attribute_not_exists(${versionName})`
          : `${versionName} = ${expression.value(version)}`;
      const schemaCondition = writableSchemaCondition(expression, attribute);

      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: key,
            UpdateExpression: `SET ${set.join(', ')} REMOVE ${remove.join(', ')}`,
            ConditionExpression: `attribute_exists(${expression.name('pk')}) AND ${versionCondition} AND ${schemaCondition}`,
            ...expression.attributes(),
          }),
        );
        return;
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
      }
    }

    throw new Error(
      `Annotation seed update for ${String(key.pk)}/${String(key.sk)} kept conflicting with concurrent writes after ${MAX_ANNOTATION_ATTEMPTS} attempts`,
    );
  }

  /** Read-merge-write guarded by `annotationVersion`; retries when another writer got there first. */
  private async patchAnnotation<T extends Trace | TraceRun>(
    key: Item,
    attribute: RecordAttribute,
    input: { annotation: TraceAnnotation; merge?: boolean },
  ): Promise<T | null> {
    for (let attempt = 0; attempt < MAX_ANNOTATION_ATTEMPTS; attempt++) {
      const { Item: item } = await this.client.send(
        new GetCommand({ TableName: this.tableName, Key: key, ConsistentRead: true }),
      );
      if (!item?.[attribute]) return null;

      const version = typeof item.annotationVersion === 'number' ? item.annotationVersion : 0;
      const annotation = mergeTraceAnnotation(
        readRecord<T>(item, attribute).annotation,
        input.annotation,
        input.merge ?? true,
      );

      const expression = new ExpressionBuilder();
      const annotationName = expression.name('annotation');
      const versionName = expression.name('annotationVersion');
      const set = [`${versionName} = ${expression.value(version + 1)}`];
      // Also drop any legacy annotation stored inside the record document.
      const remove = [`${expression.name(attribute)}.${annotationName}`];
      if (annotation === undefined) remove.push(annotationName);
      else set.push(`${annotationName} = ${expression.value(annotation)}`);
      const versionCondition =
        version === 0
          ? `attribute_not_exists(${versionName})`
          : `${versionName} = ${expression.value(version)}`;
      const schemaCondition = writableSchemaCondition(expression, attribute);

      try {
        const result = await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: key,
            UpdateExpression: `SET ${set.join(', ')} REMOVE ${remove.join(', ')}`,
            ConditionExpression: `attribute_exists(${expression.name('pk')}) AND ${versionCondition} AND ${schemaCondition}`,
            ReturnValues: 'ALL_NEW',
            ...expression.attributes(),
          }),
        );
        return result.Attributes ? readRecord<T>(result.Attributes, attribute) : null;
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
      }
    }

    throw new Error(
      `Annotation update for ${String(key.pk)}/${String(key.sk)} kept conflicting with concurrent writes after ${MAX_ANNOTATION_ATTEMPTS} attempts`,
    );
  }
}

const SAFE_EXPRESSION_NAME = /^[A-Za-z0-9_]+$/;

/** Collects `#name` / `:value` placeholders so expressions never collide with reserved words. */
class ExpressionBuilder {
  private readonly names: Record<string, string> = {};
  private readonly nameToPlaceholder = new Map<string, string>();
  private readonly values: Record<string, unknown> = {};
  private nextSafeNameIndex = 0;

  name(attribute: string): string {
    const existing = this.nameToPlaceholder.get(attribute);
    if (existing) return existing;

    let placeholder: string;
    if (SAFE_EXPRESSION_NAME.test(attribute) && !(`#${attribute}` in this.names)) {
      placeholder = `#${attribute}`;
    } else {
      do {
        placeholder = `#n_${this.nextSafeNameIndex}`;
        this.nextSafeNameIndex += 1;
      } while (placeholder in this.names);
    }
    this.names[placeholder] = attribute;
    this.nameToPlaceholder.set(attribute, placeholder);
    return placeholder;
  }

  value(value: unknown): string {
    const placeholder = `:v${Object.keys(this.values).length}`;
    this.values[placeholder] = value;
    return placeholder;
  }

  attributes(): {
    ExpressionAttributeNames: Record<string, string>;
    ExpressionAttributeValues?: Record<string, unknown>;
  } {
    return {
      ExpressionAttributeNames: this.names,
      ...(Object.keys(this.values).length > 0 ? { ExpressionAttributeValues: this.values } : {}),
    };
  }
}

/** Condition ensuring a writer never overwrites an item written by a newer schema version. */
function writableSchemaCondition(
  expression: ExpressionBuilder,
  attribute: RecordAttribute,
): string {
  const schemaVersionName = expression.name('schemaVersion');
  const recordName = expression.name(attribute);
  const maxVersion = expression.value(CURRENT_SCHEMA_VERSION);
  return `(attribute_not_exists(${schemaVersionName}) OR ${schemaVersionName} <= ${maxVersion}) AND (attribute_not_exists(${recordName}.${schemaVersionName}) OR ${recordName}.${schemaVersionName} <= ${maxVersion})`;
}

/** Rebuilds and upcasts a record with its annotation from the top-level attribute (or legacy location). */
function tryReadRecord<T extends Trace | TraceRun>(
  item: Item,
  attribute: RecordAttribute,
): SchemaUpcastResult<T> {
  const recordId =
    typeof item.pk === 'string' && typeof item.sk === 'string'
      ? item.sk === TRACE_SK
        ? item.pk
        : `${item.pk}/${item.sk.slice('RUN#'.length)}`
      : undefined;

  if (item.schemaVersion !== undefined) {
    const topVersion = item.schemaVersion;
    if (
      typeof topVersion !== 'number' ||
      !Number.isInteger(topVersion) ||
      topVersion < 1 ||
      topVersion > CURRENT_SCHEMA_VERSION
    ) {
      return {
        ok: false,
        error: new UnsupportedSchemaVersionError({
          kind: attribute,
          foundVersion: typeof topVersion === 'number' ? topVersion : undefined,
          maxSupportedVersion: CURRENT_SCHEMA_VERSION,
          recordId,
        }),
      };
    }
  }

  const rawRecord = item[attribute];
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return {
      ok: false,
      error: new UnsupportedSchemaVersionError({
        kind: attribute,
        foundVersion: undefined,
        maxSupportedVersion: CURRENT_SCHEMA_VERSION,
        recordId,
      }),
    };
  }

  const { annotation: legacyAnnotation, keep: legacyKeep, ...record } = rawRecord as Item;
  const annotation = (item.annotation as TraceAnnotation | undefined) ?? legacyAnnotation;
  const keep = item.keep === true || (item.keep === undefined && legacyKeep === true);
  const combined: Item = {
    ...record,
    ...(annotation !== undefined ? { annotation } : {}),
    ...(attribute === 'trace' && keep ? { keep: true } : {}),
  };
  return (
    attribute === 'trace' ? tryUpcastTrace(combined, recordId) : tryUpcastRun(combined, recordId)
  ) as SchemaUpcastResult<T>;
}

function matchesPostReadQuery(trace: Trace, query: ListTracesQuery): boolean {
  if (query.labels && !matchesLabelFilter(readLabels(trace.annotation), query.labels)) {
    return false;
  }
  if (
    query.hasTruncatedPayloads !== undefined &&
    Boolean(trace.hasTruncatedPayloads) !== query.hasTruncatedPayloads
  ) {
    return false;
  }
  if (
    query.keep !== undefined &&
    Boolean(trace.keep || trace.annotation?.keep === true) !== query.keep
  ) {
    return false;
  }
  return true;
}

function validateStoredTagGroupsConfig(config: ProjectTagGroupsConfig): ProjectTagGroupsConfig {
  const previousVersion =
    Number.isInteger(config.version) && config.version >= 1 ? config.version - 1 : 0;
  const parsedDate = config.updatedAt ? new Date(config.updatedAt) : new Date();
  const now = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  return validateTagGroupsConfig(
    {
      projectId: config.projectId,
      groups: config.groups,
      previousVersion,
      updatedBy: config.updatedBy,
    },
    now,
  );
}

function readRecord<T extends Trace | TraceRun>(item: Item, attribute: RecordAttribute): T {
  const result = tryReadRecord<T>(item, attribute);
  if (!result.ok) throw result.error;
  return result.value;
}

function runSk(runId: string): string {
  return `RUN#${runId}`;
}

function isConditionalCheckFailed(error: unknown): boolean {
  return error instanceof Error && error.name === 'ConditionalCheckFailedException';
}

async function forEachConcurrently<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Reads one list partition page by page, newest first, handing out one trace item at a time. */
class ListStream {
  private readonly buffer: Item[] = [];
  private nextStartKey: Item | undefined;
  private exhausted = false;
  private lastTaken: Item | undefined;

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly input: QueryCommandInput,
    private readonly keyAttributes: string[],
    private readonly startKey: Item | undefined,
    private readonly pageBudget?: { remaining: number },
  ) {
    this.nextStartKey = startKey;
  }

  /** Next item without consuming it; fetches pages (of up to `limit` evaluated items) as needed. */
  async peek(limit?: number): Promise<Item | undefined> {
    while (this.buffer.length === 0 && !this.exhausted) {
      if (this.pageBudget && this.pageBudget.remaining <= 0) {
        return undefined;
      }
      if (this.pageBudget) {
        this.pageBudget.remaining -= 1;
      }
      const page = await this.client.send(
        new QueryCommand({
          ...this.input,
          ExclusiveStartKey: this.nextStartKey,
          ...(limit !== undefined ? { Limit: limit } : {}),
        }),
      );
      this.buffer.push(...(page.Items ?? []).filter((item) => item.trace));
      this.nextStartKey = page.LastEvaluatedKey;
      this.exhausted = !page.LastEvaluatedKey;
    }
    return this.buffer[0];
  }

  take(): Item {
    const item = this.buffer.shift();
    if (!item) throw new Error('ListStream.take() called without a peeked item');
    this.lastTaken = item;
    return item;
  }

  get done(): boolean {
    return this.exhausted && this.buffer.length === 0;
  }

  /** Where the next page resumes: right after the last item handed out. */
  get resumeKey(): Item | undefined {
    if (this.buffer.length === 0) return this.nextStartKey;
    const item = this.lastTaken;
    if (!item) return this.startKey;
    return Object.fromEntries(this.keyAttributes.map((attribute) => [attribute, item[attribute]]));
  }
}

function projectKey(projectId: string): string {
  return `PROJECT#${projectId}`;
}

/** Stable FNV-1a hash of the trace id, so a trace always lands in the same shard. */
function shardOf(traceId: string, shards: number): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < traceId.length; index++) {
    hash ^= traceId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % shards;
}

function encodeCursor(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify({ v: 2, after: cursor }), 'utf-8').toString('base64url');
}

/** Cursors from before sharding were a bare LastEvaluatedKey for the single list partition. */
function decodeCursor(cursor: string | undefined, sources: ListSource[]): ListCursor {
  if (!cursor) return {};
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8')) as Item;
    if (parsed.v === 2 && parsed.after && typeof parsed.after === 'object') {
      return parsed.after as ListCursor;
    }
    return sources.length === 1 ? { [sources[0].partitionKey]: parsed } : {};
  } catch {
    return {};
  }
}

export function resolveDynamoStructureStoreOptionsFromEnv(
  overrides: Partial<DynamoStructureStoreAdapterOptions> = {},
): DynamoStructureStoreAdapterOptions {
  const tableName = overrides.tableName ?? process.env.TRACE_DYNAMO_TABLE;
  if (!tableName) {
    throw new Error('TRACE_DYNAMO_TABLE is required for DynamoStructureStoreAdapter');
  }

  return {
    ...overrides,
    tableName,
    region: overrides.region ?? process.env.AWS_REGION,
    endpoint: overrides.endpoint ?? process.env.AWS_ENDPOINT_URL,
    listShards: overrides.listShards ?? parseListShards(process.env.TRACE_DYNAMO_LIST_SHARDS),
    projectIndexName:
      overrides.projectIndexName ?? (process.env.TRACE_DYNAMO_PROJECT_INDEX || undefined),
    ttlSeconds:
      overrides.ttlSeconds ??
      parsePositiveInteger('TRACE_DYNAMO_TTL_SECONDS', process.env.TRACE_DYNAMO_TTL_SECONDS),
    ttlAttribute: overrides.ttlAttribute ?? (process.env.TRACE_DYNAMO_TTL_ATTRIBUTE || undefined),
  };
}

function parseListShards(value: string | undefined): number | undefined {
  return parsePositiveInteger('TRACE_DYNAMO_LIST_SHARDS', value);
}

function parsePositiveInteger(name: string, value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got "${value}"`);
  }
  return parsed;
}
