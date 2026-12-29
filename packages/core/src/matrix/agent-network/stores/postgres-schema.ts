/** The schema of `createPostgresStore`: its names and the statements that create it. */

/** Default `schema` of the Postgres store. */
export const DEFAULT_POSTGRES_SCHEMA = 'm4trix';

/**
 * The version of the tables below. A change of the tables adds statements that also upgrade the
 * tables of every earlier version (`ALTER TABLE … ADD COLUMN IF NOT EXISTS`) and raises it. It may
 * only add: tables are migrated before a deploy, and the servers of the old version still use them.
 */
export const POSTGRES_SCHEMA_VERSION = 1;

const TABLES = [
  'schema',
  'contexts',
  'events',
  'runs',
  'trees',
  'owners',
  'notes',
  'messages',
] as const;

/** The store's tables by what they hold, as they are written in SQL: `"m4trix".m4trix_events`. */
export type PostgresTables = { readonly [Table in (typeof TABLES)[number]]: string };

/**
 * The table names in `schema`. They carry a prefix, so `public` is a safe choice too.
 * Throws for a name that would have to be escaped: it becomes part of the SQL text.
 */
export function postgresTables(schema: string): PostgresTables {
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(schema)) {
    throw new Error(
      `createPostgresStore: schema must be a plain name (letters, digits and _, at most 63), got ` +
        JSON.stringify(schema),
    );
  }
  return Object.fromEntries(
    TABLES.map((table) => [table, `"${schema}".m4trix_${table}`]),
  ) as PostgresTables;
}

/** The statements that create the tables, or bring them up to date; each does nothing twice. */
function statements(t: PostgresTables): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${t.schema} (
  version int PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`,

    // One row per conversation. Whoever changes a conversation locks its row first. `seq` numbers
    // its events; `open_runs` holds its open runs: { run id: network whose place it takes | null }.
    // Ids are ordered by their bytes, so those that begin with the same text are next to each other.
    `CREATE TABLE IF NOT EXISTS ${t.contexts} (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  namespace text NOT NULL,
  context_id text COLLATE "C" NOT NULL,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  seq bigint NOT NULL DEFAULT 0,
  open_runs jsonb NOT NULL DEFAULT '{}',
  last_event_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (namespace, context_id)
) WITH (fillfactor = 70)`,

    // `json`, not `jsonb`: it keeps the text as it is, key order and `\u0000` included.
    `CREATE TABLE IF NOT EXISTS ${t.events} (
  context bigint NOT NULL REFERENCES ${t.contexts} ON DELETE CASCADE,
  seq bigint NOT NULL,
  run_id text NOT NULL,
  name text NOT NULL,
  event_id text,
  event json NOT NULL,
  PRIMARY KEY (context, seq)
)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS m4trix_events_event_id ON ${t.events} (context, event_id)`,
    `CREATE INDEX IF NOT EXISTS m4trix_events_run ON ${t.events} (context, run_id, seq)`,
    `CREATE INDEX IF NOT EXISTS m4trix_events_name ON ${t.events} (context, name, seq)`,

    // A root run with its descendants, as long as one of them is open. Who owns them is kept here,
    // once for all, so a claim is one update.
    `CREATE TABLE IF NOT EXISTS ${t.trees} (
  id uuid PRIMARY KEY,
  network text NOT NULL,
  owner text NOT NULL,
  epoch bigint NOT NULL,
  crashes bigint NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp()
)`,
    `CREATE INDEX IF NOT EXISTS m4trix_trees_owner ON ${t.trees} (owner)`,

    // The epoch and the crashes of an open run are those of its tree, less what the tree had
    // before the run was opened (the _before columns); close writes down what they were.
    `CREATE TABLE IF NOT EXISTS ${t.runs} (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  context bigint NOT NULL REFERENCES ${t.contexts} ON DELETE CASCADE,
  namespace text NOT NULL,
  run_id text NOT NULL,
  network text NOT NULL,
  idempotency_key text,
  parent_run_id text,
  root_run_id text NOT NULL,
  tree uuid NOT NULL,
  epoch_before bigint NOT NULL,
  crashes_before bigint NOT NULL,
  data json NOT NULL,
  open boolean NOT NULL DEFAULT true,
  epoch bigint,
  crashes bigint,
  owner text,
  result json,
  UNIQUE (namespace, run_id),
  UNIQUE (namespace, network, idempotency_key)
)`,
    `CREATE INDEX IF NOT EXISTS m4trix_runs_context ON ${t.runs} (context)`,
    `CREATE INDEX IF NOT EXISTS m4trix_runs_open ON ${t.runs} (tree) WHERE open`,

    // The leases, one row per process.
    `CREATE TABLE IF NOT EXISTS ${t.owners} (
  owner text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  released boolean NOT NULL DEFAULT false,
  lapses bigint NOT NULL DEFAULT 0
)`,

    `CREATE TABLE IF NOT EXISTS ${t.notes} (
  run bigint NOT NULL REFERENCES ${t.runs} ON DELETE CASCADE,
  id text NOT NULL,
  value json NOT NULL,
  PRIMARY KEY (run, id)
)`,

    `CREATE TABLE IF NOT EXISTS ${t.messages} (
  run bigint NOT NULL REFERENCES ${t.runs} ON DELETE CASCADE,
  id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  body json NOT NULL,
  acknowledged boolean NOT NULL DEFAULT false,
  PRIMARY KEY (run, id)
)`,

    `INSERT INTO ${t.schema} (version) VALUES (${POSTGRES_SCHEMA_VERSION}) ON CONFLICT DO NOTHING`,
  ];
}

/**
 * The SQL that creates the tables of `createPostgresStore({ schema })`. Put it into a migration of
 * your project:
 *
 * ```ts
 * process.stdout.write(postgresStoreSchema()); // > migrations/0007_m4trix.sql
 * ```
 *
 * It also upgrades the tables of an earlier version, and does nothing on tables that are up to date.
 * So when a new version of this package needs other tables, make a new migration with its output.
 * The schema itself is created too, unless it is `public`. `store.migrate()` runs the same
 * statements from within your app.
 */
export function postgresStoreSchema(schema: string = DEFAULT_POSTGRES_SCHEMA): string {
  const all = statements(postgresTables(schema));
  if (schema !== 'public') all.unshift(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  // The empty file of `drizzle-kit generate --custom` is a comment without an end of line. What is
  // appended to it has to begin with something that may be part of that.
  const title = `-- Tables of the Postgres store of @m4trix/core, version ${POSTGRES_SCHEMA_VERSION}`;
  return `${title}\n${all.join(';\n\n')};\n`;
}

/**
 * The same as one statement, which `query` can run whatever protocol its driver uses:
 * it is all applied or not at all, one process at a time, and leaves tables alone that are of this
 * version or of a later one (an older process may start during a deploy). It then needs no right to
 * create anything.
 */
export function postgresMigrateStatement(schema: string): string {
  const t = postgresTables(schema);
  return `DO $m4trix$
BEGIN
PERFORM pg_advisory_xact_lock(hashtextextended('m4trix migrate ${schema}', 0));
IF to_regclass('${t.schema}') IS NOT NULL THEN
  IF (SELECT max(version) FROM ${t.schema}) >= ${POSTGRES_SCHEMA_VERSION} THEN RETURN; END IF;
END IF;
IF to_regnamespace('"${schema}"') IS NULL THEN CREATE SCHEMA "${schema}"; END IF;
${statements(t).join(';\n\n')};
END
$m4trix$`;
}
