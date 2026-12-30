import type * as Duration from 'effect/Duration';
import { toMillis } from '../../duration.js';
import { childContextPrefix } from '../child-context.js';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  EventPage,
  ReadContextOptions,
  StoredEvent,
} from './agent-network-store.js';
import { askPatiently, codesOf, isAway } from './database-away.js';
import {
  DEFAULT_POSTGRES_SCHEMA,
  POSTGRES_SCHEMA_VERSION,
  postgresMigrateStatement,
  postgresTables,
} from './postgres-schema.js';
import {
  nobodyAfter,
  RunFencedError,
  type RunLedger,
  type RunMessage,
  type RunRecord,
  type RunRef,
} from './run-ledger.js';

/**
 * Runs one SQL statement with `$1`, `$2`, … for its parameters and resolves with the rows as
 * objects. The one thing the store needs of a Postgres driver:
 *
 * ```ts
 * // pg
 * const query: PostgresQuery = (text, values, name) => pool.query({ text, values, name });
 * // postgres.js
 * const query: PostgresQuery = async (text, params) => ({
 *   rows: await sql.unsafe(text, params, { prepare: true }),
 * });
 * ```
 *
 * `name` is there to have the statement prepared: Postgres then plans it a few times for each
 * connection, not every time, and planning takes longer than anything else about it. The same text
 * always has the same name, and another text another one. It is `undefined` for what cannot be
 * prepared. Leave it out behind a pooler that does not know prepared statements, such as PgBouncer
 * before 1.21 in transaction mode.
 *
 * Every parameter is a string or null and every column that comes back is text, so the type
 * parsers and serialisers of the driver make no difference.
 */
export type PostgresQuery = (
  text: string,
  params: Array<string | null>,
  name?: string,
) => Promise<{ readonly rows: ReadonlyArray<unknown> }>;

/**
 * Names a statement by its text: a connection may have prepared those of another schema, or of
 * another version of this package, and Postgres refuses a name that has another text there. Short
 * enough for Postgres, which cuts names after 63 bytes. (The hash is cyrb53.)
 */
function statementName(text: string): string {
  let [a, b] = [0xdeadbeef, 0x41c6ce57];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & b) + (a >>> 0);
  return `m4trix_${hash.toString(36).padStart(11, '0')}`;
}

export type PostgresStoreOptions = {
  readonly query: PostgresQuery;
  /**
   * The Postgres schema that holds the store's tables. Default `'m4trix'`. Letters, digits and
   * `_`. Two schemas are two separate stores.
   */
  readonly schema?: string;
};

/** The store `createPostgresStore` returns: every optional member of a store is there. */
export interface PostgresStore extends AgentNetworkStore {
  readLatest: NonNullable<AgentNetworkStore['readLatest']>;
  readEnds: NonNullable<AgentNetworkStore['readEnds']>;
  deleteContext: NonNullable<AgentNetworkStore['deleteContext']>;
  /**
   * Rejects when the tables are missing, older than this version of the package needs, or not to be
   * read by this user of the database. Only reads. `network.start()` asks it by itself. While the
   * database cannot be reached it resolves: that says nothing about the tables.
   */
  check: NonNullable<AgentNetworkStore['check']>;
  readonly runs: RunLedger;
  /**
   * Creates the tables from within your app, or upgrades them after an update of this package. Only
   * for apps without migrations of their own: the others put `postgresStoreSchema()` into one, and
   * nothing changes the tables while the app runs. Nobody calls it but you.
   *
   * Call it before the network starts. It does nothing on tables that are up to date, and any number
   * of processes may call it at once.
   */
  migrate(): Promise<void>;
  /**
   * Deletes the conversations without an event for `olderThan`, such as `'30 days'` or a number of
   * milliseconds, with everything that belongs to them, and resolves with how many it deleted.
   * Never one in which a run is open, however old. Works in small steps, so it can run next to
   * everything else, e.g. once a day.
   */
  purge(options: { readonly olderThan: Duration.Input }): Promise<number>;
}

function ageMillis(age: Duration.Input): number {
  const millis = toMillis(age);
  if (!(millis > 0 && Number.isFinite(millis))) {
    throw new Error(
      `PostgresStore: olderThan must be a positive age like '30 days', got ${String(age)}`,
    );
  }
  return millis;
}

/** Conversations `purge` deletes per statement. */
const PURGE_BATCH = 200;

/** Leases that ended this long ago are of processes that are gone: `purge` forgets them. */
const FORGET_OWNERS_AFTER = '7 days';

/** How often `open` looks again when what stood in its way was gone before it could say what. */
const OPEN_ATTEMPTS = 50;

const toJson = (value: unknown): string => JSON.stringify(value) ?? 'null';

/** What Postgres calls a table that is not there, and a column (an SQLSTATE). */
const NOT_THERE: readonly unknown[] = ['42P01', '42703'];

const outOfDate = (schema: string, cause?: unknown): Error => {
  const given = schema === DEFAULT_POSTGRES_SCHEMA ? '' : `'${schema}'`;
  const error = new Error(
    `The tables of the Postgres store in the schema "${schema}" are missing or out of date. Run a ` +
      `migration with the SQL of \`postgresStoreSchema(${given})\`, or let your app create them: ` +
      'call `await store.migrate()` before the network starts.',
  );
  return cause === undefined ? error : Object.assign(error, { cause });
};

/** A row as the statements below give it: every column text, JSON where it is structured. */
type Row = { readonly r: string };

/** A record as the database writes it: `null` where a field is absent. */
type RecordRow = {
  readonly [Field in keyof RunRecord]: RunRecord[Field] | null;
} & { readonly hasResult: boolean };

const recordOf = (row: RecordRow): RunRecord => {
  const { hasResult, result, parentRunId, idempotencyKey, ...rest } = row;
  return {
    ...(rest as Omit<RunRecord, 'result' | 'parentRunId' | 'idempotencyKey'>),
    ...(parentRunId !== null && { parentRunId }),
    ...(idempotencyKey !== null && { idempotencyKey }),
    ...(hasResult && { result }),
  };
};

/**
 * An `AgentNetworkStore` in Postgres (13 or later), with the ledger of runs that several
 * processes share. Core brings no driver: pass your own as `query`, and end its pool yourself.
 *
 * ```ts
 * import { Pool } from 'pg';
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * const store = createPostgresStore({
 *   query: (text, values, name) => pool.query({ text, values, name }), // `name`: prepare it once
 * });
 *
 * const network = AgentNetwork.setup(setup, { name: 'support', store });
 * ```
 *
 * - Its tables come with your own migrations: `postgresStoreSchema()` is the SQL. The store creates
 *   and changes no tables, unless you call `store.migrate()`.
 * - Every statement stands on its own; nothing expects two of them on one connection. Any pool
 *   works, also one that is shared with the rest of the application or that sits behind a
 *   transaction-mode pooler.
 * - While the database is away (a restart, a failover, a lost connection), a statement is tried again
 *   for up to 8 seconds. No statement does anything twice.
 * - It relies on `READ COMMITTED`, the default isolation level of Postgres. With a stricter default
 *   nothing gets lost, but statements that meet fail with a serialization error.
 */
export function createPostgresStore(options: PostgresStoreOptions): PostgresStore {
  const { query, schema = DEFAULT_POSTGRES_SCHEMA } = options;
  const t = postgresTables(schema);

  /*
   * How the statements stay correct when several processes meet:
   *
   * - A statement sees the data as it was when it began, also after it waited for a lock. What has
   *   to be decided "now" is therefore read from the row that was locked (Postgres gives the
   *   current version of that one), or left to a unique index; never to a sub-select. Where the
   *   answer needs more than that, a second statement looks after the first one has settled it.
   * - Rows are always locked in this order, so two statements never wait for each other:
   *   contexts, runs, trees, owners. The exceptions wait for nobody: `claim` skips what is locked,
   *   and `heartbeat` holds the row of its owner, for which only other statements about that
   *   owner's lease wait, as their last step.
   * - Rows others may change are never locked or updated in a join with a CTE that writes. When
   *   such a row has changed meanwhile, Postgres 18.1 reads the CTE once more, and fails.
   */

  /** The error of the driver; for tables that are missing or too old one that says what to do. */
  const explained = (error: unknown): unknown =>
    codesOf(error).some((code) => NOT_THERE.includes(code)) ? outOfDate(schema, error) : error;

  const names = new Map<string, string>();
  const nameOf = (text: string): string => {
    const name = names.get(text) ?? statementName(text);
    names.set(text, name);
    return name;
  };

  const rows = async <R>(text: string, ...params: ReadonlyArray<string | number | undefined>) => {
    const values = params.map((param) => (param === undefined ? null : String(param)));
    try {
      const result = await askPatiently(() => query(text, values, nameOf(text)));
      return (result.rows as readonly Row[]).map((row) => JSON.parse(row.r) as R);
    } catch (error) {
      throw explained(error);
    }
  };

  const row = async <R>(
    text: string,
    ...params: ReadonlyArray<string | number | undefined>
  ): Promise<R> => {
    const [first] = await rows<R>(text, ...params);
    return first as R;
  };

  /** `now() + <param> milliseconds`, or a part of them. */
  const after = (param: string, part = 1): string =>
    `clock_timestamp() + ${param}::text::float8 * interval '${part} millisecond'`;

  /** The epoch of the open run `r` of the tree `t` (see `postgres-schema`). */
  const EPOCH = 't.epoch - r.epoch_before';

  const RECORD = `json_build_object(
    'key', json_build_object('namespace', r.namespace, 'contextId', c.context_id),
    'runId', r.run_id,
    'epoch', CASE WHEN r.open THEN ${EPOCH} ELSE r.epoch END,
    'open', r.open,
    'network', r.network,
    'owner', CASE WHEN r.open THEN t.owner ELSE r.owner END,
    'claimable', r.open AND coalesce(o.released OR o.expires_at <= now(), true),
    'crashes', CASE WHEN r.open THEN t.crashes - r.crashes_before ELSE r.crashes END,
    'rootRunId', r.root_run_id,
    'parentRunId', r.parent_run_id,
    'idempotencyKey', r.idempotency_key,
    'data', r.data,
    'result', r.result,
    'hasResult', r.result IS NOT NULL
  )`;
  const RECORDS = `${t.runs} r
    JOIN ${t.contexts} c ON c.id = r.context
    LEFT JOIN ${t.trees} t ON r.open AND t.id = r.tree
    LEFT JOIN ${t.owners} o ON o.owner = t.owner`;

  const message = (epoch: string, owner: string): string => `json_build_object(
    'run', json_build_object(
      'key', json_build_object('namespace', r.namespace, 'contextId', c.context_id),
      'runId', r.run_id,
      'epoch', ${epoch},
      'owner', ${owner}
    ),
    'id', m.id,
    'body', m.body
  )`;

  /**
   * Starts or renews the lease of `owner`; `source` is what has to be done before.
   *
   * The lease of a process is one row, locked until the statement is committed: what all its runs do
   * must not write it each time, or they wait for each other (see `isYoung`).
   */
  const renewLease = (owner: string, leaseMs: string, source = ''): string =>
    `INSERT INTO ${t.owners} AS o (owner, expires_at)
      SELECT ${owner}::text, ${after(leaseMs)} ${source}
      ON CONFLICT (owner) DO UPDATE SET
        expires_at = CASE WHEN o.released THEN o.expires_at
          ELSE greatest(o.expires_at, excluded.expires_at) END,
        lapses = o.lapses
          + CASE WHEN NOT o.released AND o.expires_at <= clock_timestamp() THEN 1 ELSE 0 END
      RETURNING o.lapses, o.released`;

  /**
   * Whether `owner` has more than half of its lease left. It keeps it by its heartbeats, so this is
   * nearly always so. Read without a lock: a lease that is given up or runs out right now is found by
   * whoever claims, as it would be a moment later.
   */
  const isYoung = (owner: string, leaseMs: string): string =>
    `EXISTS (
      SELECT 1 FROM ${t.owners}
      WHERE owner = ${owner} AND NOT released AND expires_at > ${after(leaseMs, 0.5)}
    )`;

  /** Columns and values of an event whose four parameters start at `$first`. */
  const EVENT_COLUMNS = '(context, seq, run_id, name, event_id, event)';
  const eventValues = (first: number): string =>
    `$${first}::text, $${first + 1}::text, $${first + 2}::text, $${first + 3}::text::json`;
  const eventParams = (event: StoredEvent | undefined) =>
    event
      ? [event.meta.runId, event.name, event.meta.eventId, JSON.stringify(event)]
      : [undefined, undefined, undefined, undefined];

  const VERSION = `SELECT coalesce(max(version), 0)::text AS r FROM ${t.schema}`;

  /* ─── Events ─── */

  const HAS_EVENT = `SELECT json_build_object('found', EXISTS (
    SELECT 1 FROM ${t.contexts} c JOIN ${t.events} e ON e.context = c.id
    WHERE c.namespace = $1 AND c.context_id = $2 AND e.event_id = $3
  ))::text AS r`;

  const APPEND = `WITH ctx AS (
    INSERT INTO ${t.contexts} AS c (namespace, context_id, seq)
    SELECT $1::text, $2::text, 1
    WHERE NOT EXISTS (
      SELECT 1 FROM ${t.contexts} k JOIN ${t.events} e ON e.context = k.id
      WHERE k.namespace = $1 AND k.context_id = $2 AND e.event_id = $5
    )
    ON CONFLICT (namespace, context_id) DO UPDATE SET seq = c.seq + 1, last_event_at = now()
    RETURNING c.id, c.seq
  ), stored AS (
    INSERT INTO ${t.events} ${EVENT_COLUMNS}
    SELECT ctx.id, ctx.seq, ${eventValues(3)} FROM ctx
    ON CONFLICT (context, event_id) DO NOTHING
  )
  SELECT '{}' AS r`;

  const APPEND_GUARDED = `WITH ctx AS MATERIALIZED (
    SELECT id, open_runs FROM ${t.contexts} WHERE namespace = $1 AND context_id = $2 FOR UPDATE
  ), writer AS MATERIALIZED (
    SELECT ctx.id FROM ctx
    JOIN ${t.runs} r ON r.namespace = $1 AND r.run_id = $7 AND r.context = ctx.id
    JOIN ${t.trees} t ON t.id = r.tree
    WHERE ctx.open_runs -> $7::text IS NOT NULL AND ($8::text IS NULL OR ${EPOCH} = $8::text::bigint)
      AND ($9::text IS NULL OR t.owner = $9)
      AND NOT EXISTS (SELECT 1 FROM ${t.events} e WHERE e.context = ctx.id AND e.event_id = $5)
    FOR SHARE OF t
  ), numbered AS (
    UPDATE ${t.contexts} c SET seq = c.seq + 1, last_event_at = now()
    FROM writer WHERE c.id = writer.id
    RETURNING c.id, c.seq
  ), stored AS (
    INSERT INTO ${t.events} ${EVENT_COLUMNS}
    SELECT numbered.id, numbered.seq, ${eventValues(3)} FROM numbered
    ON CONFLICT (context, event_id) DO NOTHING
  )
  SELECT json_build_object('written', EXISTS (SELECT 1 FROM writer))::text AS r`;

  const hasEvent = async (
    { namespace, contextId }: AgentNetworkStoreKey,
    eventId: string | undefined,
  ): Promise<boolean> =>
    (await row<{ found: boolean }>(HAS_EVENT, namespace, contextId, eventId)).found;

  const READ_RUN = `SELECT e.event::text AS r
    FROM ${t.contexts} c JOIN ${t.events} e ON e.context = c.id
    WHERE c.namespace = $1 AND c.context_id = $2 AND e.run_id = $3
    ORDER BY e.seq`;

  /**
   * Reads a page. A cursor is `<generation>:<seq>`, the point after the event `seq`: `after` reads
   * the events with a higher one, `before` the others. `$3` and `$4` are the parts of the given
   * cursor, `$5` the limit, `$6` the names as JSON. Always one row at least when the context
   * exists, and `known` says whether the cursor is one of its current history (a point behind its
   * last event is not: the database was reset to an earlier state).
   */
  const readPage = (direction: 'forward' | 'backward', isFiltered: boolean): string => {
    const [range, order] =
      direction === 'forward'
        ? ['e.seq > coalesce(c.point, 0)', 'ASC']
        : ['e.seq <= coalesce(c.point, c.seq)', 'DESC'];
    const events = (condition: string): string =>
      `SELECT e.seq, e.event FROM ${t.events} e
        WHERE e.context = c.id ${condition} AND ${range}
        ORDER BY e.seq ${order} LIMIT $5::text::bigint`;
    // One index scan per name: with a single one over all names, a page of a rare event would read
    // through the whole conversation.
    const page = isFiltered
      ? `SELECT found.* FROM (SELECT DISTINCT json_array_elements_text($6::text::json) AS name) n
        CROSS JOIN LATERAL (${events('AND e.name = n.name')}) found
        ORDER BY found.seq ${order} LIMIT $5::text::bigint`
      : events('');
    return `SELECT json_build_object(
        'generation', c.generation, 'known', c.known, 'seq', e.seq, 'event', e.event
      )::text AS r
      FROM (
        SELECT k.id, k.generation, k.seq, k.known, CASE WHEN k.known THEN $4::text::bigint END AS point
        FROM (
          SELECT *, coalesce(generation::text = $3 AND $4::text::bigint <= seq, false) AS known
          FROM ${t.contexts} WHERE namespace = $1 AND context_id = $2
        ) k
      ) c
      LEFT JOIN LATERAL (${page}) e ON true
      ORDER BY e.seq`;
  };
  const PAGES = {
    forward: [readPage('forward', false), readPage('forward', true)],
    backward: [readPage('backward', false), readPage('backward', true)],
  } as const;

  type PageRow = {
    readonly generation: string;
    readonly known: boolean;
    readonly seq: number | null;
    readonly event: StoredEvent;
  };

  const readContext = async (
    key: AgentNetworkStoreKey,
    { limit, before, after: newerThan, names }: ReadContextOptions = {},
  ): Promise<EventPage> => {
    if (newerThan !== undefined && before !== undefined) {
      throw new Error('PostgresStore: readContext takes after or before, not both');
    }
    const cursor = /^([0-9a-f-]{36}):(\d{1,18})$/.exec(newerThan ?? before ?? '');
    // Reading backward, one more than asked for tells whether older events remain.
    const [statements, count] =
      newerThan === undefined
        ? [PAGES.backward, limit === undefined ? undefined : limit + 1]
        : [PAGES.forward, limit];
    const found = await rows<PageRow>(
      statements[names === undefined ? 0 : 1],
      key.namespace,
      key.contextId,
      cursor?.[1],
      cursor?.[2],
      count,
      ...(names === undefined ? [] : [JSON.stringify(names)]),
    );
    const isCurrent = found[0]?.known === true;
    if (before !== undefined && !isCurrent) return { events: [] };
    const events = found.filter((each) => each.seq !== null);
    const hasOlder = count !== limit && events.length === count;
    if (hasOlder) events.shift();
    const [oldest] = events;
    const newest = events[events.length - 1];
    return {
      events: events.map(({ event }) => event),
      ...(hasOlder && oldest && { before: `${oldest.generation}:${Number(oldest.seq) - 1}` }),
      ...(newest && { after: `${newest.generation}:${newest.seq}` }),
      ...(newerThan !== undefined && !isCurrent && { reset: true }),
    };
  };

  /** `$1`: the conversations as JSON, each `[namespace, contextId]`. */
  const READ_ENDS = `SELECT coalesce(json_agg(a.place ORDER BY a.n), '[]')::text AS r
    FROM (
      SELECT k.n, (
        SELECT c.generation || ':' || e.seq
        FROM ${t.contexts} c JOIN ${t.events} e ON e.context = c.id
        WHERE c.namespace = k.key ->> 0 AND c.context_id = k.key ->> 1
        ORDER BY e.seq DESC LIMIT 1
      ) AS place
      FROM json_array_elements($1::text::json) WITH ORDINALITY k(key, n)
    ) a`;

  /* ─── Runs ─── */

  const RENEW = `WITH lease AS (${renewLease('$1', '$2')})
    SELECT json_build_object('released', released)::text AS r FROM lease`;

  /**
   * Opens a run in one step, or leaves everything as it is and says so. The conversation's row has
   * to exist; for a new one the statement creates it, and is then to be sent again.
   */
  const OPEN = `WITH ctx AS MATERIALIZED (
    SELECT id, open_runs FROM ${t.contexts} WHERE namespace = $1 AND context_id = $2 FOR UPDATE
  ), created AS (
    INSERT INTO ${t.contexts} (namespace, context_id)
    SELECT $1::text, $2::text WHERE NOT EXISTS (SELECT 1 FROM ctx)
    ON CONFLICT DO NOTHING
  ), parent AS MATERIALIZED (
    SELECT r.root_run_id, r.tree, t.epoch, t.crashes FROM ctx
    JOIN ${t.runs} r ON r.namespace = $1 AND r.run_id = $15 AND r.open AND r.context = (
      SELECT id FROM ${t.contexts} WHERE namespace = $1 AND context_id = $14
    )
    JOIN ${t.trees} t ON t.id = r.tree
    WHERE ${EPOCH} = $16::text::bigint AND t.owner = $17
    FOR SHARE OF r, t
  ), fresh AS MATERIALIZED (
    SELECT gen_random_uuid() AS tree
  ), run AS (
    INSERT INTO ${t.runs} (
      context, namespace, run_id, network, idempotency_key, parent_run_id, root_run_id, tree,
      epoch_before, crashes_before, data
    )
    SELECT ctx.id, $1::text, $3::text, $10::text, $12::text, $15::text,
      coalesce(parent.root_run_id, $3::text), coalesce(parent.tree, fresh.tree),
      coalesce(parent.epoch, 1) - 1, coalesce(parent.crashes, 0), $13::text::json
    FROM ctx CROSS JOIN fresh LEFT JOIN parent ON true
    WHERE ($15::text IS NULL OR parent.tree IS NOT NULL) AND ($11::text <> 'exclusive' OR NOT EXISTS (
      SELECT 1 FROM jsonb_each_text(ctx.open_runs) other WHERE other.value = $10::text
    ))
    ON CONFLICT DO NOTHING
    RETURNING context, tree, root_run_id
  ), tree AS (
    INSERT INTO ${t.trees} (id, network, owner, epoch, crashes)
    SELECT run.tree, $10::text, $8::text, 1, 0 FROM run WHERE $15::text IS NULL
  ), numbered AS (
    UPDATE ${t.contexts} c SET seq = c.seq + 1, last_event_at = now(),
      open_runs = c.open_runs || jsonb_build_object(
        $3::text, CASE WHEN $11::text <> 'none' THEN $10::text END
      )
    FROM run WHERE c.id = run.context
    RETURNING c.id, c.seq
  ), stored AS (
    INSERT INTO ${t.events} ${EVENT_COLUMNS}
    SELECT numbered.id, numbered.seq, ${eventValues(4)} FROM numbered WHERE $7::text IS NOT NULL
    ON CONFLICT (context, event_id) DO NOTHING
  ), lease AS (
    ${renewLease('$8', '$9', `FROM run WHERE NOT ${isYoung('$8', '$9')}`)}
  )
  SELECT json_build_object(
    'isNew', NOT EXISTS (SELECT 1 FROM ctx),
    'rootRunId', (SELECT root_run_id FROM run),
    'released', coalesce((SELECT released FROM lease), false)
  )::text AS r`;

  /** Why `OPEN` left everything as it is. Nothing of it may be true any more by now. */
  const WHY_NOT_OPENED = `SELECT json_build_object(
    'fenced', $10::text IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM ${RECORDS}
      WHERE r.namespace = $1 AND r.run_id = $10 AND c.context_id = $9 AND r.open
        AND ${EPOCH} = $11::text::bigint AND t.owner = $12
    ),
    'taken', coalesce((
      SELECT ${RECORD} FROM ${RECORDS}
      WHERE r.namespace = $1 AND r.network = $6 AND r.idempotency_key = $8
    ), (
      SELECT ${RECORD} FROM ${RECORDS} WHERE r.namespace = $1 AND r.run_id = $3
    )),
    'isRepeated', EXISTS (
      SELECT 1 FROM ${RECORDS}
      WHERE r.namespace = $1 AND r.run_id = $3 AND c.context_id = $2
        AND r.open AND t.owner = $5 AND ${EPOCH} = 1
        AND r.idempotency_key IS NOT DISTINCT FROM $8
        AND CASE WHEN $13::text IS NULL THEN EXISTS (
          SELECT 1 FROM ${t.events} e
          WHERE e.context = c.id AND e.event_id = $4 AND e.run_id IN (r.run_id, r.parent_run_id)
        ) ELSE r.data::text = $13 END
    ),
    'holder', CASE WHEN $7::text = 'exclusive' THEN (
      SELECT ${RECORD} FROM ${RECORDS}
      WHERE c.namespace = $1 AND c.context_id = $2 AND r.open
        AND c.open_runs ->> r.run_id = $6
      ORDER BY r.id LIMIT 1
    ) END
  )::text AS r`;

  const open: RunLedger['open'] = async (input) => {
    const { key, runId, network, owner, leaseMs, slot, idempotencyKey, parent, start } = input;
    const data = toJson(input.data);
    const run = [key.namespace, key.contextId, runId] as const;
    const parentRef = [parent?.key.contextId, parent?.runId, parent?.epoch, parent?.owner] as const;
    for (let attempt = 0; attempt < OPEN_ATTEMPTS; attempt++) {
      const { isNew, rootRunId, released } = await row<{
        isNew: boolean;
        rootRunId: string | null;
        released: boolean;
      }>(
        OPEN,
        ...run,
        ...eventParams(start),
        owner,
        leaseMs,
        network,
        slot,
        idempotencyKey,
        data,
        ...parentRef,
      );
      if (isNew) continue;
      if (rootRunId !== null) {
        const opened: RunRecord = {
          key: { namespace: key.namespace, contextId: key.contextId },
          runId,
          epoch: 1,
          open: true,
          network,
          owner,
          claimable: released,
          crashes: 0,
          rootRunId,
          ...(parent && { parentRunId: parent.runId }),
          ...(idempotencyKey !== undefined && { idempotencyKey }),
          data: JSON.parse(data),
        };
        return { status: 'opened', run: opened };
      }
      const why = await row<{
        fenced: boolean;
        taken: RecordRow | null;
        isRepeated: boolean;
        holder: RecordRow | null;
      }>(
        WHY_NOT_OPENED,
        ...run,
        start?.meta.eventId,
        owner,
        network,
        slot,
        idempotencyKey,
        ...parentRef,
        start ? undefined : data,
      );
      if (parent && why.fenced) throw new RunFencedError(parent.runId);
      if (why.taken) {
        if (why.isRepeated) await rows(RENEW, owner, leaseMs);
        return { status: why.isRepeated ? 'opened' : 'duplicate', run: recordOf(why.taken) };
      }
      if (why.holder) return { status: 'busy', run: recordOf(why.holder) };
      // What was in the way has just ended.
    }
    throw new Error(
      `PostgresStore: could not open run ${JSON.stringify(runId)}: too much contention`,
    );
  };

  const refParams = ({ key, runId, epoch, owner }: RunRef) =>
    [key.namespace, key.contextId, runId, epoch, owner] as const;

  const GET = `SELECT ${RECORD}::text AS r FROM ${RECORDS}
    WHERE r.namespace = $1 AND r.run_id = $3 AND ($2::text IS NULL OR c.context_id = $2)`;

  /** The run that has the idempotency key `$3` in the network `$2`, or else the run id `$4`. */
  const NAMED = `coalesce((
      SELECT ${RECORD} FROM ${RECORDS}
      WHERE r.namespace = $1 AND r.network = $2 AND r.idempotency_key = $3
    ), (
      SELECT ${RECORD} FROM ${RECORDS} WHERE r.namespace = $1 AND r.run_id = $4
    ))`;
  const FIND = `SELECT json_build_object('found', ${NAMED})::text AS r`;

  const CLOSE = `WITH ctx AS MATERIALIZED (
    SELECT id FROM ${t.contexts} WHERE namespace = $1 AND context_id = $2 FOR UPDATE
  ), closing AS MATERIALIZED (
    SELECT r.id, ${EPOCH} AS epoch, t.crashes - r.crashes_before AS crashes, t.owner FROM ctx
    JOIN ${t.runs} r ON r.namespace = $1 AND r.run_id = $3 AND r.context = ctx.id
    JOIN ${t.trees} t ON t.id = r.tree
    WHERE r.open AND ${EPOCH} = $4::text::bigint AND t.owner = $5
    FOR NO KEY UPDATE OF r FOR SHARE OF t
  ), closed AS (
    UPDATE ${t.runs} r SET open = false, epoch = closing.epoch, crashes = closing.crashes,
      owner = closing.owner, result = $10::text::json
    FROM closing WHERE r.id = closing.id
    RETURNING r.id, r.context
  ), numbered AS (
    UPDATE ${t.contexts} c SET seq = c.seq + 1, last_event_at = now(),
      open_runs = c.open_runs - $3::text
    FROM closed WHERE c.id = closed.context
    RETURNING c.id, c.seq
  ), stored AS (
    INSERT INTO ${t.events} ${EVENT_COLUMNS}
    SELECT numbered.id, numbered.seq, ${eventValues(6)} FROM numbered WHERE $9::text IS NOT NULL
    ON CONFLICT (context, event_id) DO NOTHING
  ), acknowledged AS (
    UPDATE ${t.messages} m SET acknowledged = true, body = 'null'
    FROM closing WHERE m.run = closing.id
      AND m.id = ANY (ARRAY(SELECT json_array_elements_text($11::text::json)))
  )
  SELECT json_build_object('closed', EXISTS (SELECT 1 FROM closed))::text AS r`;

  /**
   * What a closed run left: whether it was closed by this owner in this epoch (and with this event,
   * when one is given), its messages, and a clean-up of what it needs no more. A statement of its
   * own: a message accepted while `CLOSE` waited for the run was not there yet when that one began.
   * By now the run takes none any more, and nobody can open a child in a tree without an open run.
   */
  const LEFT_BEHIND = `WITH run AS MATERIALIZED (
    SELECT r.id, r.tree FROM ${t.runs} r JOIN ${t.contexts} c ON c.id = r.context
    WHERE r.namespace = $1 AND r.run_id = $3 AND c.context_id = $2
      AND NOT r.open AND r.epoch = $4::text::bigint AND r.owner = $5
      AND ($6::text IS NULL OR EXISTS (
        SELECT 1 FROM ${t.events} e WHERE e.context = c.id AND e.event_id = $7
      ))
  ), notes AS (
    DELETE FROM ${t.notes} n USING run WHERE n.run = run.id
  ), tree AS (
    DELETE FROM ${t.trees} t USING run
    WHERE t.id = run.tree AND NOT EXISTS (SELECT 1 FROM ${t.runs} r WHERE r.tree = t.id AND r.open)
  )
  SELECT json_build_object('closed', EXISTS (SELECT 1 FROM run), 'messages', coalesce((
    SELECT json_agg(${message('r.epoch', 'r.owner')} ORDER BY m.seq) FROM run
    JOIN ${t.runs} r ON r.id = run.id
    JOIN ${t.contexts} c ON c.id = r.context
    JOIN ${t.messages} m ON m.run = r.id AND NOT m.acknowledged
  ), '[]'))::text AS r`;

  const close: RunLedger['close'] = async (ref, { event, result, acknowledge = [] } = {}) => {
    const run = refParams(ref);
    const { closed } = await row<{ closed: boolean }>(
      CLOSE,
      ...run,
      ...eventParams(event),
      result === undefined ? undefined : toJson(result),
      JSON.stringify(acknowledge),
    );
    // Not open any more: a repeated call has to name the event that ended the run.
    const end = closed ? undefined : event;
    const left = await row<{ closed: boolean; messages: readonly RunMessage[] }>(
      LEFT_BEHIND,
      ...run,
      end?.name,
      end?.meta.eventId,
    );
    if (!closed && !left.closed) throw new RunFencedError(ref.runId);
    return left.messages;
  };

  /** The open run of a `RunRef`, held until the statement is done. */
  const HELD_RUN = `SELECT r.id FROM ${t.runs} r
    JOIN ${t.contexts} c ON c.id = r.context
    JOIN ${t.trees} t ON t.id = r.tree
    WHERE r.namespace = $1 AND c.context_id = $2 AND r.run_id = $3 AND r.open
      AND ${EPOCH} = $4::text::bigint AND t.owner = $5
    FOR SHARE OF r, t`;

  const NOTE = `WITH run AS MATERIALIZED (${HELD_RUN}), noted AS (
    INSERT INTO ${t.notes} (run, id, value)
    SELECT run.id, $6::text, $7::text::json FROM run
    ON CONFLICT DO NOTHING
    RETURNING value
  )
  SELECT json_build_object('isStored', note.value IS NOT NULL, 'value', note.value)::text AS r
  FROM run LEFT JOIN LATERAL (
    SELECT value FROM noted
    UNION ALL SELECT n.value FROM ${t.notes} n WHERE n.run = run.id AND n.id = $6
  ) note ON true`;

  const NOTES = `WITH run AS MATERIALIZED (${HELD_RUN})
    SELECT json_build_object('id', n.id, 'value', n.value)::text AS r
    FROM run LEFT JOIN ${t.notes} n ON n.run = run.id`;

  const HAS_MESSAGE = `SELECT json_build_object('accepted', EXISTS (
    SELECT 1 FROM ${t.runs} r
    JOIN ${t.contexts} c ON c.id = r.context
    JOIN ${t.messages} m ON m.run = r.id
    WHERE r.namespace = $1 AND c.context_id = $2 AND r.run_id = $3 AND m.id = $4
  ))::text AS r`;

  const SEND = `WITH run AS MATERIALIZED (
    SELECT r.id FROM ${t.runs} r JOIN ${t.contexts} c ON c.id = r.context
    WHERE r.namespace = $1 AND c.context_id = $2 AND r.run_id = $3 AND r.open
    FOR SHARE OF r
  ), sent AS (
    INSERT INTO ${t.messages} (run, id, body)
    SELECT run.id, $4::text, $5::text::json FROM run
    ON CONFLICT DO NOTHING
  )
  SELECT json_build_object('accepted', EXISTS (SELECT 1 FROM run))::text AS r`;

  /**
   * The lease comes first: while others claim runs of this owner, it waits for them, so what it
   * says about lapses is not outdated by the time it is read. Whether a run still belongs to the
   * owner is then read from the locked tree. A run another statement holds is being closed or
   * deleted, a message another one holds is being acknowledged: both are past this one.
   */
  const HEARTBEAT = `WITH lease AS (${renewLease('$1', '$2')}
  ), acknowledged AS (
    UPDATE ${t.messages} m SET acknowledged = true, body = 'null'
    FROM (
      SELECT m.run, m.id
      FROM json_to_recordset($3::text::json)
        AS a (namespace text, context_id text, run_id text, epoch bigint, id text)
      JOIN ${t.runs} r ON r.namespace = a.namespace AND r.run_id = a.run_id AND r.open
      JOIN ${t.contexts} c ON c.id = r.context AND c.context_id = a.context_id
      JOIN ${t.trees} t ON t.id = r.tree AND t.owner = $1 AND ${EPOCH} = a.epoch
      JOIN ${t.messages} m ON m.run = r.id AND m.id = a.id AND NOT m.acknowledged
      WHERE EXISTS (SELECT 1 FROM lease)
      FOR SHARE OF r SKIP LOCKED FOR UPDATE OF m SKIP LOCKED FOR SHARE OF t
    ) held
    WHERE m.run = held.run AND m.id = held.id
    RETURNING m.run, m.id
  )
  SELECT json_build_object('lapses', (SELECT lapses FROM lease), 'messages', coalesce((
    SELECT json_agg(${message(EPOCH, 't.owner')} ORDER BY r.id, m.seq)
    FROM ${t.trees} t
    JOIN ${t.runs} r ON r.tree = t.id AND r.open
    JOIN ${t.contexts} c ON c.id = r.context
    JOIN ${t.messages} m ON m.run = r.id AND NOT m.acknowledged
    WHERE t.owner = $1
      AND NOT EXISTS (SELECT 1 FROM acknowledged a WHERE a.run = m.run AND a.id = m.id)
  ), '[]'))::text AS r`;

  /**
   * Locking the lease of the silent owner settles a race with its next heartbeat: either that came
   * first and the runs are not claimable, or it waits and then reports the lapse.
   */
  const CLAIM = `WITH claimable AS MATERIALIZED (
    SELECT t.id, o.released FROM ${t.trees} t JOIN ${t.owners} o ON o.owner = t.owner
    WHERE t.network = $2 AND t.owner <> $1 AND (o.released OR o.expires_at <= now())
      AND EXISTS (SELECT 1 FROM ${t.runs} r WHERE r.tree = t.id AND r.open)
    ORDER BY t.opened_at, t.id LIMIT $3::text::bigint
    FOR UPDATE OF t SKIP LOCKED FOR SHARE OF o SKIP LOCKED
  )
  UPDATE ${t.trees} t SET owner = $1::text, epoch = t.epoch + 1,
    crashes = t.crashes + CASE WHEN claimable.released THEN 0 ELSE 1 END
  FROM claimable WHERE t.id = claimable.id
  RETURNING json_build_object('tree', t.id)::text AS r`;

  const openRecords = (condition: string): string =>
    `SELECT ${RECORD}::text AS r FROM ${RECORDS}
    WHERE r.open AND ${condition}
    ORDER BY t.opened_at, t.id, r.id`;
  const OWNED = openRecords('t.owner = $1');
  const CLAIMED = openRecords('t.id IN (SELECT json_array_elements_text($1::text::json)::uuid)');

  const RELEASE = `INSERT INTO ${t.owners} AS o (owner, expires_at, released, lapses)
    VALUES ($1::text, now(), true, 1)
    ON CONFLICT (owner) DO UPDATE SET released = true,
      lapses = o.lapses + CASE WHEN o.released THEN 0 ELSE 1 END
    RETURNING '{}' AS r`;

  /**
   * The tree goes to an owner that is no process, and whose lease has ended: whatever looks for such
   * trees finds it. As in `HELD_RUN`, whose it is until then is read from the locked tree. The row of
   * that owner is left alone unless it is old: `claim` skips the trees of one that is locked, and
   * `purge` deletes only those that are much older.
   */
  const RELEASE_RUN = `WITH held AS MATERIALIZED (
    SELECT t.id FROM ${t.runs} r
    JOIN ${t.contexts} c ON c.id = r.context
    JOIN ${t.trees} t ON t.id = r.tree
    WHERE r.namespace = $1 AND c.context_id = $2 AND r.run_id = $3 AND r.open
      AND ${EPOCH} = $4::text::bigint AND t.owner = $5
    FOR SHARE OF r FOR UPDATE OF t
  ), nobody AS (
    INSERT INTO ${t.owners} (owner, expires_at, released)
    SELECT $6::text, now(), true FROM held WHERE NOT EXISTS (
      SELECT 1 FROM ${t.owners} WHERE owner = $6 AND expires_at > now() - interval '1 hour'
    )
    ON CONFLICT (owner) DO UPDATE SET expires_at = excluded.expires_at
  )
  UPDATE ${t.trees} t SET owner = $6::text FROM held WHERE t.id = held.id
  RETURNING '{}' AS r`;

  const runs: RunLedger = {
    durable: true,
    open,
    close,

    get: async (key, runId) => {
      const [found] = await rows<RecordRow>(GET, key.namespace, key.contextId, runId);
      return found && recordOf(found);
    },

    find: async ({ namespace, network, idempotencyKey, runId }) => {
      const names = [namespace, network, idempotencyKey, runId] as const;
      const { found } = await row<{ found: RecordRow | null }>(FIND, ...names);
      return found ? recordOf(found) : undefined;
    },

    note: async (ref, id, value) => {
      const params = [...refParams(ref), id, toJson(value)] as const;
      for (;;) {
        const [noted] = await rows<{ isStored: boolean; value: unknown }>(NOTE, ...params);
        if (!noted) throw new RunFencedError(ref.runId);
        if (noted.isStored) return noted.value;
        // Another call has just stored one, too late for this statement to see it.
      }
    },

    notes: async (ref) => {
      const found = await rows<{ id: string | null; value: unknown }>(NOTES, ...refParams(ref));
      if (found.length === 0) throw new RunFencedError(ref.runId);
      return found.flatMap(({ id, value }) => (id === null ? [] : [{ id, value }]));
    },

    send: async (key, runId, { id, body }) => {
      const message = [key.namespace, key.contextId, runId, id] as const;
      const sent = await row<{ accepted: boolean }>(SEND, ...message, toJson(body));
      return sent.accepted || (await row<{ accepted: boolean }>(HAS_MESSAGE, ...message)).accepted;
    },

    heartbeat: ({ owner, leaseMs, acknowledge = [] }) => {
      const acknowledged = acknowledge.map(({ run: { key, runId, epoch }, id }) => ({
        namespace: key.namespace,
        context_id: key.contextId,
        run_id: runId,
        epoch,
        id,
      }));
      return row(HEARTBEAT, owner, leaseMs, JSON.stringify(acknowledged));
    },

    claim: async ({ owner, leaseMs, network, limit }) => {
      // Before the claim rather than in it: two processes that both slept through their leases
      // would otherwise hold each other's.
      const { released } = await row<{ released: boolean }>(RENEW, owner, leaseMs);
      if (released) return [];
      const claimed = await rows<{ tree: string }>(CLAIM, owner, network, limit);
      if (claimed.length === 0) return [];
      // Afterwards: a child opened while the claim waited is only visible now.
      const trees = JSON.stringify(claimed.map(({ tree }) => tree));
      return (await rows<RecordRow>(CLAIMED, trees)).map(recordOf);
    },

    owned: async (owner) => (await rows<RecordRow>(OWNED, owner)).map(recordOf),

    release: async (owner) => {
      await rows(RELEASE, owner);
    },

    releaseRun: async (ref) => {
      await rows(RELEASE_RUN, ...refParams(ref), nobodyAfter(ref.owner));
    },
  };

  /* ─── Upkeep ─── */

  /** Deletes the conversation `$2` and those from `$3` up to `$4`, locked in one order as above. */
  const DELETE_CONTEXTS = `WITH doomed AS MATERIALIZED (
    SELECT id FROM ${t.contexts}
    WHERE namespace = $1 AND (context_id = $2 OR (context_id >= $3 AND context_id < $4))
    ORDER BY id FOR UPDATE
  )
  DELETE FROM ${t.contexts} c USING doomed WHERE c.id = doomed.id
  RETURNING '{}' AS r`;

  const PURGE = `WITH old AS MATERIALIZED (
    SELECT id FROM ${t.contexts}
    WHERE id > $1::text::bigint AND open_runs = '{}'
      AND last_event_at < now() - $2::text::float8 * interval '1 millisecond'
    ORDER BY id LIMIT ${PURGE_BATCH} FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ${t.contexts} c USING old WHERE c.id = old.id
  RETURNING json_build_object('id', c.id)::text AS r`;

  /** Trees without an open run (their conversation was deleted), and processes long gone. */
  const PURGE_TREES = `DELETE FROM ${t.trees} WHERE id IN (
      SELECT t.id FROM ${t.trees} t
      WHERE NOT EXISTS (SELECT 1 FROM ${t.runs} r WHERE r.tree = t.id AND r.open)
      FOR UPDATE SKIP LOCKED
    )
    RETURNING '{}' AS r`;
  const PURGE_OWNERS = `DELETE FROM ${t.owners} WHERE owner IN (
      SELECT o.owner FROM ${t.owners} o
      WHERE o.expires_at < now() - interval '${FORGET_OWNERS_AFTER}'
        AND NOT EXISTS (SELECT 1 FROM ${t.trees} t WHERE t.owner = o.owner)
      FOR UPDATE SKIP LOCKED
    )
    RETURNING '{}' AS r`;

  return {
    runs,

    append: async (key, event, guard) => {
      const params = [key.namespace, key.contextId, ...eventParams(event)];
      if (!guard) {
        await rows(APPEND, ...params);
        return;
      }
      const { written } = await row<{ written: boolean }>(
        APPEND_GUARDED,
        ...params,
        guard.runId,
        guard.epoch,
        guard.owner,
      );
      if (!written && !(await hasEvent(key, event.meta.eventId))) {
        throw new RunFencedError(guard.runId);
      }
    },

    readRun: ({ namespace, contextId }, runId) => rows(READ_RUN, namespace, contextId, runId),

    readContext,

    readLatest: async (key, names) => {
      const { events, after } = await readContext(key, { names, limit: 1 });
      const [event] = events;
      return event && after !== undefined ? { event, after } : undefined;
    },

    readEnds: async (keys) => {
      const asked = keys.map(({ namespace, contextId }) => [namespace, contextId]);
      const ends = await row<ReadonlyArray<string | null>>(READ_ENDS, JSON.stringify(asked));
      return ends.map((end) => end ?? undefined);
    },

    deleteContext: async ({ namespace, contextId }) => {
      const prefix = childContextPrefix(contextId);
      // It ends with a `/`, and a `0` comes right after that.
      const children = [prefix, `${prefix.slice(0, -1)}0`] as const;
      await rows(DELETE_CONTEXTS, namespace, contextId, ...children);
      // A child run may have begun meanwhile. No more can, now that the one above it is gone.
      await rows(DELETE_CONTEXTS, namespace, undefined, ...children);
    },

    check: async () => {
      let version: unknown;
      try {
        const [found] = (await query(VERSION, [], nameOf(VERSION))).rows as readonly Row[];
        version = found && JSON.parse(found.r);
      } catch (error) {
        // It is asked before anybody waits for an answer: whoever needs one tries again for longer.
        if (isAway(error)) return;
        throw explained(error);
      }
      if (typeof version !== 'number' || version < POSTGRES_SCHEMA_VERSION) throw outOfDate(schema);
    },

    migrate: async () => {
      await askPatiently(() => query(postgresMigrateStatement(schema), []));
    },

    purge: async ({ olderThan }) => {
      const millis = ageMillis(olderThan);
      let deleted = 0;
      for (let last = 0, isMore = true; isMore; ) {
        const batch = await rows<{ id: number }>(PURGE, last, millis);
        deleted += batch.length;
        last = Math.max(last, ...batch.map(({ id }) => id));
        isMore = batch.length > 0;
      }
      await rows(PURGE_TREES);
      await rows(PURGE_OWNERS);
      return deleted;
    },
  };
}
