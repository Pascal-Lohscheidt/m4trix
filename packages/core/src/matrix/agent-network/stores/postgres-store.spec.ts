// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import type * as Duration from 'effect/Duration';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import type { AgentNetworkStore } from './agent-network-store.js';
import { freshKey, makeEvent, names, unique } from './contract-fixtures.js';
import { postgresStoreSchema } from './postgres-schema.js';
import {
  createPostgresStore,
  type PostgresQuery,
  type PostgresStore,
  type PostgresStoreOptions,
} from './postgres-store.js';
import type { OpenRun, RunLedger, RunRecord } from './run-ledger.js';
import { runStoreContract } from './store-contract.js';

/**
 * A Postgres server to run the contract on as well, e.g. `postgres://localhost:5432/postgres`. The
 * tests only use a schema of their own there, which they drop at the end.
 */
const SERVER = process.env.TEST_POSTGRES_URL;

const DAY = 86_400_000;

const input = (run: Partial<OpenRun> = {}): OpenRun => {
  const key = run.key ?? freshKey(run.parent?.key.namespace);
  const runId = run.runId ?? unique('run');
  return {
    key,
    runId,
    start: makeEvent(key, runId, 'start'),
    owner: 'process-1',
    leaseMs: 60_000,
    network: 'network',
    slot: 'shared',
    data: null,
    ...run,
  };
};

describe('createPostgresStore on PGlite', () => {
  let db: PGlite;
  const query: PostgresQuery = (text, params) => db.query(text, params);
  const count = async (table: string): Promise<number> => {
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
    return rows[0]?.n ?? -1;
  };
  let schemas = 0;
  /** A store of its own, for tests about all of its rows. */
  const freshStore = async (use: PostgresQuery = query) => {
    const schema = `own_${schemas++}`;
    const store = createPostgresStore({ query: use, schema });
    await store.migrate();
    return { store, schema, table: (name: string) => `${schema}.m4trix_${name}` };
  };

  beforeAll(async () => {
    db = new PGlite();
    await createPostgresStore({ query }).migrate();
  }, 60_000);
  afterAll(() => db.close());

  runStoreContract({ describe, it, expect }, () => createPostgresStore({ query }));

  describe('migrate', () => {
    it('may run any number of times, also at once, and keeps what is there', async () => {
      const { store, table } = await freshStore();
      const key = freshKey();
      await store.append(key, makeEvent(key, 'run-1', 'a'));

      await Promise.all([store.migrate(), store.migrate(), store.migrate()]);

      expect(names((await store.readContext(key)).events)).toEqual(['a']);
      expect(await count(table('schema'))).toBe(1);
    });

    it('brings older tables up to date and leaves newer ones alone', async () => {
      const { store, schema, table } = await freshStore();
      const hasIndex = async (): Promise<boolean> =>
        (
          await db.query('SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2', [
            schema,
            'm4trix_events_name',
          ])
        ).rows.length > 0;

      // Tables of a version before this one: what is missing is added.
      await db.exec(
        `DROP INDEX ${schema}.m4trix_events_name; UPDATE ${table('schema')} SET version = 0`,
      );
      await store.migrate();
      expect(await hasIndex()).toBe(true);

      // An old process starting during a deploy must not touch what the new one has set up.
      await db.exec(
        `DROP INDEX ${schema}.m4trix_events_name; INSERT INTO ${table('schema')} VALUES (99)`,
      );
      await store.migrate();
      expect(await hasIndex()).toBe(false);
    });

    it('two schemas are two stores', async () => {
      const [one, two] = [await freshStore(), await freshStore()];
      const key = freshKey();
      await one.store.append(key, makeEvent(key, 'run-1', 'a'));

      expect((await two.store.readContext(key)).events).toEqual([]);
    });

    it.each([
      '',
      'a b',
      'a"b',
      "a'b",
      '1a',
      'a.b',
      'x'.repeat(64),
    ])('refuses the schema name %j', (schema) => {
      expect(() => createPostgresStore({ query, schema })).toThrow(/schema must be a plain name/);
      expect(() => postgresStoreSchema(schema)).toThrow(/schema must be a plain name/);
    });
  });

  describe('postgresStoreSchema', () => {
    const shape = async (schema: string) => {
      const columns = await db.query(
        `SELECT table_name, column_name, data_type, is_nullable, column_default
         FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2`,
        [schema],
      );
      const indexes = await db.query(
        `SELECT replace(indexdef, $1 || '.', '') AS def FROM pg_indexes
         WHERE schemaname = $1 ORDER BY 1`,
        [schema],
      );
      return [columns.rows, indexes.rows];
    };

    it('is a migration that gives the same tables as `migrate`, and may run again', async () => {
      const { schema } = await freshStore();
      const migration = postgresStoreSchema('migrated');
      await db.exec(migration);
      await db.exec(migration);

      expect(await shape('migrated')).toEqual(await shape(schema));
      expect(await count('migrated.m4trix_schema')).toBe(1);
      const store = createPostgresStore({ query, schema: 'migrated' });
      await store.check();
      const { status } = await store.runs.open(input());
      expect(status).toBe('opened');
    });

    it('upgrades older tables as `migrate` does', async () => {
      const { store, schema, table } = await freshStore();
      const upToDate = await shape(schema);
      await db.exec(
        `DROP INDEX ${schema}.m4trix_events_name; UPDATE ${table('schema')} SET version = 0`,
      );
      await expect(store.check()).rejects.toThrow('out of date');

      await db.exec(postgresStoreSchema(schema));

      expect(await shape(schema)).toEqual(upToDate);
      await store.check();
    });

    it('may be appended to a file that ends in the middle of a comment', async () => {
      await db.exec(
        `-- Custom SQL migration file, put your code below! --${postgresStoreSchema('custom')}`,
      );
      await createPostgresStore({ query, schema: 'custom' }).check();
    });

    it('creates the schema, but not public', async () => {
      expect(postgresStoreSchema()).toContain('CREATE SCHEMA IF NOT EXISTS "m4trix"');
      expect(postgresStoreSchema('public')).not.toContain('CREATE SCHEMA');

      await db.exec(postgresStoreSchema('public'));
      const store = createPostgresStore({ query, schema: 'public' });
      const key = freshKey();
      await store.append(key, makeEvent(key, 'run-1', 'a'));
      expect(await count('public.m4trix_events')).toBe(1);
    });
  });

  describe('check', () => {
    const versionsOf = async (table: (name: string) => string) =>
      (await db.query(`SELECT version FROM ${table('schema')} ORDER BY 1`)).rows;

    it('is content with the tables of this version, and of a later one', async () => {
      const { store, table } = await freshStore();
      await expect(store.check()).resolves.toBeUndefined();

      // The new version has migrated, and a server of this one starts again.
      await db.exec(`INSERT INTO ${table('schema')} VALUES (99)`);
      await expect(store.check()).resolves.toBeUndefined();
    });

    it('refuses tables that are missing or older, and changes nothing', async () => {
      const missing = createPostgresStore({ query, schema: 'absent' });
      await expect(missing.check()).rejects.toMatchObject({
        message:
          'The tables of the Postgres store in the schema "absent" are missing or out of date. ' +
          "Run a migration with the SQL of `postgresStoreSchema('absent')`, or let your app create " +
          'them: call `await store.migrate()` before the network starts.',
        cause: expect.objectContaining({ code: '42P01' }),
      });
      const { rows } = await db.query("SELECT to_regnamespace('absent') AS found");
      expect(rows).toEqual([{ found: null }]);

      const { store, table } = await freshStore();
      await db.exec(`UPDATE ${table('schema')} SET version = 0`);
      await expect(store.check()).rejects.toThrow('missing or out of date');
      expect(await versionsOf(table)).toEqual([{ version: 0 }]);
      // A migration that was cut off before its last statement.
      await db.exec(`DELETE FROM ${table('schema')}`);
      await expect(store.check()).rejects.toThrow('missing or out of date');
    });

    it('says nothing while the database is away, at once', async () => {
      const refused = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
      let asked = 0;
      const store = createPostgresStore({
        query: async () => {
          asked += 1;
          throw refused;
        },
      });
      await expect(store.check()).resolves.toBeUndefined();
      expect(asked).toBe(1);
    });

    it.each([
      ['6', { code: '42P01' }],
      ['7', { driverAdapterError: { cause: { originalCode: '42P01' } } }],
    ])('knows missing tables from Prisma %s, too', async (_, meta) => {
      const failed = Object.assign(new Error('Raw query failed'), { code: 'P2010', meta });
      const store = createPostgresStore({ query: () => Promise.reject(failed) });
      await expect(store.check()).rejects.toMatchObject({
        message: expect.stringContaining('missing or out of date'),
        cause: failed,
      });
    });

    it('passes on any other error', async () => {
      const denied = Object.assign(new Error('permission denied'), { code: '42501' });
      const store = createPostgresStore({ query: () => Promise.reject(denied) });
      await expect(store.check()).rejects.toBe(denied);
    });
  });

  it('an app that may only read and write rows needs no more, once the tables are there', async () => {
    const { schema, store } = await freshStore();
    await db.exec(`CREATE ROLE app;
      GRANT USAGE ON SCHEMA ${schema} TO app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO app;
      SET ROLE app`);
    try {
      await store.check();
      const { run } = await store.runs.open(input());
      await store.runs.note(run, 'step', 1);
      await store.runs.send(run.key, run.runId, { id: 'm1', body: 'hi' });
      await store.append(run.key, makeEvent(run.key, run.runId, 'a'), run);
      await store.runs.close(run);
      await store.deleteContext(run.key);
      expect(await store.purge({ olderThan: '1 day' })).toBe(0);
      // It changes nothing on tables that are up to date, so it needs no right to.
      await store.migrate();
      const other = createPostgresStore({ query, schema: 'elsewhere' });
      await expect(other.migrate()).rejects.toMatchObject({ code: '42501' });
    } finally {
      await db.exec('RESET ROLE');
    }
  });

  describe('purge', () => {
    const age = (table: (name: string) => string, days: number) =>
      db.exec(`UPDATE ${table('contexts')} SET last_event_at = now() - interval '${days} days'`);

    it('deletes the conversations without an event for that long, runs and all', async () => {
      const { store, table } = await freshStore();
      const { run } = await store.runs.open(input());
      await store.runs.send(run.key, run.runId, { id: 'm1', body: 'hi' });
      await store.runs.close(run, { event: makeEvent(run.key, run.runId, 'end') });
      await age(table, 31);
      const recent = freshKey();
      await store.append(recent, makeEvent(recent, 'run-2', 'a'));

      expect(await store.purge({ olderThan: '30 days' })).toBe(1);

      expect(names((await store.readContext(recent)).events)).toEqual(['a']);
      expect((await store.readContext(run.key)).events).toEqual([]);
      expect(await store.runs.get(run.key, run.runId)).toBeUndefined();
      expect(await count(table('events'))).toBe(1);
      for (const name of ['runs', 'trees', 'messages']) expect(await count(table(name))).toBe(0);
      expect(await store.purge({ olderThan: '30 days' })).toBe(0);
    });

    it('never touches a conversation in which a run is open', async () => {
      const { store, table } = await freshStore();
      const { run } = await store.runs.open(input());
      await store.runs.release(run.owner);
      await age(table, 400);

      expect(await store.purge({ olderThan: '1 day' })).toBe(0);
      const claim = { owner: 'process-2', leaseMs: 60_000, network: run.network, limit: 1 };
      const [claimed] = await store.runs.claim(claim);

      await store.runs.close(claimed as RunRecord);
      // Ending the run was the last thing that happened there.
      expect(await store.purge({ olderThan: '1 day' })).toBe(0);
      await age(table, 2);
      expect(await store.purge({ olderThan: '1 day' })).toBe(1);
    });

    it('goes on until nothing is left', async () => {
      const { store, table } = await freshStore();
      await db.exec(
        `INSERT INTO ${table('contexts')} (namespace, context_id, last_event_at)
         SELECT 'n', 'c' || i, now() - interval '2 days' FROM generate_series(1, 450) i`,
      );

      expect(await store.purge({ olderThan: '1 day' })).toBe(450);
      expect(await count(table('contexts'))).toBe(0);
    });

    it('forgets processes and trees nothing refers to any more', async () => {
      const { store, table } = await freshStore();
      const { run: deleted } = await store.runs.open(input({ owner: 'gone' }));
      await store.runs.open(input({ owner: 'silent' }));
      await store.runs.heartbeat({ owner: 'alive', leaseMs: 60_000 });
      await store.deleteContext(deleted.key);
      await db.exec(
        `UPDATE ${table('owners')} SET expires_at = now() - interval '8 days' WHERE owner <> 'alive'`,
      );

      await store.purge({ olderThan: '1 day' });

      expect(await count(table('trees'))).toBe(1);
      const { rows } = await db.query(`SELECT owner FROM ${table('owners')} ORDER BY owner`);
      // `silent` still has a run: its lease says that it can be claimed.
      expect(rows).toEqual([{ owner: 'alive' }, { owner: 'silent' }]);
    });

    it.each([
      ['90 seconds', 89_000, 91_000],
      ['1.5 hours', 5_390_000, 5_410_000],
      ['2 weeks', 14 * DAY - 10_000, 14 * DAY + 10_000],
      [60_000, 50_000, 70_000],
      [{ days: 1, hours: 12 }, 1.5 * DAY - 10_000, 1.5 * DAY + 10_000],
    ] as const)('takes the age %s', async (olderThan, younger, older) => {
      const { store, table } = await freshStore();
      for (const [contextId, millis] of [
        ['younger', younger],
        ['older', older],
      ]) {
        await db.query(
          `INSERT INTO ${table('contexts')} (namespace, context_id, last_event_at)
           VALUES ('n', $1, now() - $2::float8 * interval '1 millisecond')`,
          [contextId, millis],
        );
      }

      expect(await store.purge({ olderThan })).toBe(1);
      const { rows } = await db.query(`SELECT context_id FROM ${table('contexts')}`);
      expect(rows).toEqual([{ context_id: 'younger' }]);
    });

    it.each([
      '30',
      '30 parsecs',
      '-1 day',
      '0 days',
      '',
      0,
      -5,
      Number.NaN,
      Infinity,
    ])('refuses the age %j, before it deletes anything', async (olderThan) => {
      const { store, table } = await freshStore();
      const key = freshKey();
      await store.append(key, makeEvent(key, 'run-1', 'a'));

      const purge = store.purge({ olderThan: olderThan as Duration.Input });

      await expect(purge).rejects.toThrow(/olderThan must be a positive age/);
      expect(await count(table('contexts'))).toBe(1);
    });
  });

  describe('what is stored', () => {
    it('keeps the JSON as it is: the order of keys, \\u0000, long numbers', async () => {
      const store = createPostgresStore({ query });
      const key = freshKey();
      const payload = { z: 1, a: '\u0000 😀', m: { y: 0.1, b: 1e21 } };
      await store.append(key, makeEvent(key, 'run-1', 'a', payload));
      const { run } = await store.runs.open(input({ key, data: payload }));

      const [event] = (await store.readContext(key)).events;
      expect(JSON.stringify(event?.payload)).toBe(JSON.stringify(payload));
      expect(JSON.stringify((await store.runs.get(key, run.runId))?.data)).toBe(
        JSON.stringify(payload),
      );
    });

    it('tells a result of null from none, and keeps undefined as null', async () => {
      const store = createPostgresStore({ query });
      const { run: one } = await store.runs.open(input({ data: undefined }));
      const { run: two } = await store.runs.open(input());
      await store.runs.close(one, { result: null });
      await store.runs.close(two, {});

      expect(one.data).toBeNull();
      expect(await store.runs.get(one.key, one.runId)).toHaveProperty('result', null);
      expect(await store.runs.get(two.key, two.runId)).not.toHaveProperty('result');
    });

    it('drops the body of an acknowledged message', async () => {
      const { store, table } = await freshStore();
      const { run } = await store.runs.open(input());
      await store.runs.send(run.key, run.runId, { id: 'm1', body: 'secret' });
      const { messages } = await store.runs.heartbeat({ owner: run.owner, leaseMs: 60_000 });
      await store.runs.heartbeat({ owner: run.owner, leaseMs: 60_000, acknowledge: messages });

      const { rows } = await db.query(`SELECT body::text FROM ${table('messages')}`);
      expect(rows).toEqual([{ body: 'null' }]);
    });
  });

  describe('cursors', () => {
    it('a cursor from after a backup reads as a reset once the backup is restored', async () => {
      const { store, table } = await freshStore();
      const key = freshKey();
      for (const name of ['a', 'b', 'c']) await store.append(key, makeEvent(key, 'run-1', name));
      const { after: head } = await store.readContext(key);

      await db.exec(
        `DELETE FROM ${table('events')} WHERE seq = 3; UPDATE ${table('contexts')} SET seq = 2`,
      );

      const page = await store.readContext(key, { after: head });
      expect([names(page.events), page.reset]).toEqual([['a', 'b'], true]);
      expect(await store.readContext(key, { before: head })).toEqual({ events: [] });
    });

    it('refuses after together with before', async () => {
      const store = createPostgresStore({ query });
      await expect(store.readContext(freshKey(), { after: 'x', before: 'x' })).rejects.toThrow(
        /after or before, not both/,
      );
    });
  });

  // What another process does between two statements of a call, played by the query function.
  describe('when others get in between', () => {
    it('open starts the run when the one in its way has just ended', async () => {
      const ledger = createPostgresStore({ query }).runs;
      const { run: holder } = await ledger.open(input({ slot: 'exclusive' }));
      let asked = 0;
      const store = createPostgresStore({
        query: async (text, params) => {
          if (text.includes("'holder'") && asked++ === 0) await ledger.close(holder);
          return query(text, params);
        },
      });

      const answer = await store.runs.open(input({ key: holder.key, slot: 'exclusive' }));

      expect([asked, answer.status]).toEqual([1, 'opened']);
    });

    it('open gives up when the reason never shows', async () => {
      const store = createPostgresStore({
        query: async (text) => {
          const r = text.includes("'holder'")
            ? { fenced: false, taken: null, isRepeated: false, holder: null }
            : { isNew: false, rootRunId: null, released: null };
          return { rows: [{ r: JSON.stringify(r) }] };
        },
      });

      await expect(store.runs.open(input({ runId: 'run-1' }))).rejects.toThrow(
        /could not open run "run-1": too much contention/,
      );
    });

    it('note asks again when another value arrived too late to be seen', async () => {
      const ledger = createPostgresStore({ query }).runs;
      const { run } = await ledger.open(input());
      let asked = 0;
      const store = createPostgresStore({
        query: async (text, params) => {
          if (!text.includes("'isStored'") || asked++ > 0) return query(text, params);
          await ledger.note(run, 'step', 'theirs');
          return { rows: [{ r: '{"isStored":false,"value":null}' }] };
        },
      });

      expect(await store.runs.note(run, 'step', 'mine')).toBe('theirs');
      expect(asked).toBe(2);
    });
  });

  it('passes the error of the driver on', async () => {
    const down = new Error('connection refused');
    const store = createPostgresStore({ query: () => Promise.reject(down) });
    const key = freshKey();

    await expect(store.append(key, makeEvent(key, 'run-1', 'a'))).rejects.toBe(down);
    await expect(store.readContext(key)).rejects.toBe(down);
    await expect(store.runs.open(input())).rejects.toBe(down);
    await expect(store.migrate()).rejects.toBe(down);
  });

  it('says what to do when its tables are not there, or are those of an older version', async () => {
    const isTold = (code: string) => ({
      message: expect.stringMatching(/postgresStoreSchema\('\w+'\).+await store\.migrate\(\)/),
      cause: expect.objectContaining({ code }),
    });
    const key = freshKey();
    const missing = createPostgresStore({ query, schema: 'nowhere' });
    const { store: old, table } = await freshStore();
    await db.exec(`ALTER TABLE ${table('events')} DROP COLUMN event_id CASCADE`);

    await expect(missing.append(key, makeEvent(key, 'run-1', 'a'))).rejects.toMatchObject(
      isTold('42P01'),
    );
    await expect(missing.runs.open(input())).rejects.toMatchObject(isTold('42P01'));
    await expect(missing.purge({ olderThan: '1 day' })).rejects.toMatchObject(isTold('42P01'));
    await expect(old.append(key, makeEvent(key, 'run-1', 'a'))).rejects.toMatchObject(
      isTold('42703'),
    );
  });

  describe('the lease of a process that opens runs', () => {
    const leaseOf = async (table: string) => {
      const { rows } = await db.query<{ version: string; left: number }>(
        `SELECT xmin::text AS version, extract(epoch FROM expires_at - now())::float8 AS left
         FROM ${table}`,
      );
      return rows[0] as { version: string; left: number };
    };

    // All runs of a process would wait for each other there: it is one row.
    it('is not written again while more than half of it is left', async () => {
      const { store, table } = await freshStore();
      await store.runs.open(input());
      const { version } = await leaseOf(table('owners'));

      const { status, run } = await store.runs.open(input());

      expect([status, run.claimable]).toEqual(['opened', false]);
      expect((await leaseOf(table('owners'))).version).toBe(version);
    });

    it('is renewed when less is left', async () => {
      const { store, table } = await freshStore();
      await store.runs.open(input());
      await db.exec(`UPDATE ${table('owners')} SET expires_at = now() + interval '29 seconds'`);

      await store.runs.open(input());

      expect((await leaseOf(table('owners'))).left).toBeGreaterThan(50);
    });
  });

  it('names each statement, so that a driver can have it prepared', async () => {
    const sent: Array<{ text: string; name: string | undefined }> = [];
    const { store } = await freshStore((text, params, name) => {
      sent.push({ text, name });
      return query(text, params, name);
    });
    for (let i = 0; i < 2; i++) {
      const { run } = await store.runs.open(input());
      await store.append(run.key, makeEvent(run.key, run.runId, 'a'), run);
      await store.readContext(run.key);
      await store.runs.close(run);
    }
    const [migration, ...statements] = sent;

    // It runs once, and `DO` cannot be prepared.
    expect(migration).toEqual({ text: expect.stringMatching(/^DO /), name: undefined });
    const texts = new Set(statements.map(({ text }) => text));
    expect(texts.size).toBe(5);
    // One name for each text, whatever the version and the schema: a connection may see several.
    expect(new Set(statements.map(({ name }) => name)).size).toBe(5);
    expect(new Set(statements.map(({ text, name }) => `${name} ${text}`)).size).toBe(5);
    for (const { name } of statements) expect(name).toMatch(/^m4trix_[0-9a-z]{8,40}$/);
  });

  it('needs nothing of a driver: one statement at a time, text in and text out', async () => {
    const sent: Array<{ text: string; params: Array<string | null> }> = [];
    const answered: unknown[] = [];
    const { store } = await freshStore(async (text, params) => {
      sent.push({ text, params });
      const { rows } = await query(text, params);
      answered.push(...rows);
      return { rows };
    });
    const { run } = await store.runs.open(input({ idempotencyKey: 'order-1' }));
    const { run: child } = await store.runs.open(input({ parent: run }));
    await store.runs.note(run, 'step', 1);
    await store.runs.notes(run);
    await store.runs.send(run.key, run.runId, { id: 'm1', body: 1 });
    await store.append(run.key, makeEvent(run.key, run.runId, 'a'), run);
    const { messages } = await store.runs.heartbeat({ owner: run.owner, leaseMs: 60_000 });
    await store.runs.heartbeat({ owner: run.owner, leaseMs: 60_000, acknowledge: messages });
    await store.runs.close(child);
    const page = await store.readContext(run.key, { limit: 1, names: ['a', 'start'] });
    await store.readContext(run.key, { after: page.after });
    await store.readRun(run.key, run.runId);
    await store.runs.releaseRun?.(run);
    await store.runs.release(run.owner);
    await store.runs.claim({ owner: 'process-2', leaseMs: 60_000, network: run.network, limit: 1 });
    await store.purge({ olderThan: '1 day' });

    expect(sent.length).toBeGreaterThan(15);
    for (const { text, params } of sent) {
      expect(params.every((param) => param === null || typeof param === 'string')).toBe(true);
      // Every parameter is used: `postgres.js` and `pg` refuse one the statement does not have.
      params.forEach((_, i) => {
        expect(text).toMatch(new RegExp(`\\$${i + 1}(?!\\d)`));
      });
      if (!text.startsWith('DO ')) expect(text).not.toContain(';');
    }
    for (const row of answered) expect(row).toEqual({ r: expect.any(String) });
  });

  describe('types', () => {
    it('is a store with everything optional there', () => {
      const store = createPostgresStore({ query });
      expectTypeOf(store).toEqualTypeOf<PostgresStore>();
      expectTypeOf(store).toExtend<AgentNetworkStore>();
      expectTypeOf(store.runs).toEqualTypeOf<RunLedger>();
      expectTypeOf(store.deleteContext).toBeFunction();
      expectTypeOf(store.readLatest).toBeFunction();
      expectTypeOf(store.check).returns.toEqualTypeOf<Promise<void>>();
      expectTypeOf(store.migrate).returns.toEqualTypeOf<Promise<void>>();
      expectTypeOf(store.purge).returns.toEqualTypeOf<Promise<number>>();
      expectTypeOf<PostgresQuery>().parameters.toEqualTypeOf<
        [text: string, params: Array<string | null>, name?: string]
      >();
      // What does without a parameter may leave it out.
      expectTypeOf(async (_text: string) => ({ rows: [] })).toExtend<PostgresQuery>();
      expectTypeOf<PostgresStoreOptions['schema']>().toEqualTypeOf<string | undefined>();
      expectTypeOf(postgresStoreSchema).returns.toEqualTypeOf<string>();
    });

    it('an age is a duration, as everywhere', () => {
      expectTypeOf<Parameters<PostgresStore['purge']>[0]>().toEqualTypeOf<{
        readonly olderThan: Duration.Input;
      }>();
    });
  });
});

describe.skipIf(!SERVER)('createPostgresStore on TEST_POSTGRES_URL', () => {
  const schema = `m4trix_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  // Nothing connects before the first query.
  const sql = postgres(SERVER ?? '', { max: 10, onnotice: () => {} });
  const query: PostgresQuery = async (text, params) => ({ rows: await sql.unsafe(text, params) });

  beforeAll(async () => {
    const stores = [1, 2, 3, 4].map(() => createPostgresStore({ query, schema }));
    await Promise.all(stores.map((store) => store.migrate()));
  }, 60_000);
  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sql.end();
  });

  runStoreContract({ describe, it, expect }, () => createPostgresStore({ query, schema }));

  describe('with prepared statements', () => {
    const prepared: PostgresQuery = async (text, params) => ({
      rows: await sql.unsafe(text, params, { prepare: true }),
    });
    runStoreContract({ describe, it, expect }, () =>
      createPostgresStore({ query: prepared, schema }),
    );
  });

  it('of many processes that start one run each in a conversation one gets through', async () => {
    const stores = Array.from({ length: 10 }, () => createPostgresStore({ query, schema }));
    for (let round = 0; round < 20; round++) {
      const key = freshKey();
      const answers = await Promise.all(
        stores.map(({ runs }, i) =>
          runs.open(input({ key, owner: `process-${i}`, slot: 'exclusive' })),
        ),
      );
      expect(answers.filter(({ status }) => status === 'opened')).toHaveLength(1);
    }
  });

  it('writers that hurry never make a reader miss an event', async () => {
    const store = createPostgresStore({ query, schema });
    const key = freshKey();
    let isDone = false;
    const seen: string[] = [];
    const follow = async (): Promise<void> => {
      for (let after: string | undefined; ; ) {
        const wasDone = isDone;
        const { events, after: head, reset } = await store.readContext(key, { after });
        expect(reset).toBeUndefined();
        seen.push(...events.map(({ meta }) => String(meta.eventId)));
        after = head ?? after;
        if (wasDone && events.length === 0) return;
      }
    };
    const reading = follow();
    await Promise.all(
      Array.from({ length: 8 }, async (_, w) => {
        for (let i = 0; i < 25; i++) await store.append(key, makeEvent(key, `run-${w}`, 'a'));
      }),
    );
    isDone = true;
    await reading;

    const { events } = await store.readContext(key);
    expect(events).toHaveLength(200);
    expect(seen).toEqual(events.map(({ meta }) => meta.eventId));
  });
});
