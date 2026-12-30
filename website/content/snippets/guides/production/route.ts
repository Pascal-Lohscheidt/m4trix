import { inspect } from 'node:util';
import { anthropic } from '@ai-sdk/anthropic';
import {
  aiSdkModel,
  type ChatModel,
  chatEndpoint,
  createPostgresStore,
  LoopAgent,
} from '@m4trix/core';
import {
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  Tracer,
  TraceStore,
  toM4trixTracer,
} from '@m4trix/tracing';
import { OtlpHttpExporter, withOtlpExport } from '@m4trix/tracing/otel';
import { jsonSchema, streamText } from 'ai';
import postgres from 'postgres';
import { userOf } from '@/lib/session'; // your sign-in

// ── The database ────────────────────────────────────────────────────────────────────────────────
const sql = postgres(process.env.DATABASE_URL ?? '', {
  max: 10, // connections of one server
  // In seconds: give up what gets no answer, and look for the database again soon.
  connect_timeout: 3,
  query_timeout: 5,
  backoff: 1,
});
const store = createPostgresStore({
  query: async (text, params) => ({ rows: await sql.unsafe(text, params, { prepare: true }) }),
});

/** Dollars that a user has spent in the last 24 hours. */
async function spentToday(userId: string): Promise<number> {
  const [row] = await sql`
    SELECT sum((e.event->'payload'->'usage'->>'costUsd')::float8) AS dollars
    FROM m4trix.m4trix_contexts c JOIN m4trix.m4trix_events e ON e.context = c.id
    WHERE c.namespace = ${`principal:${userId}`} AND c.last_event_at > now() - interval '1 day'
      AND e.name LIKE 'm4trix:run.%' AND e.event->'meta'->>'parentRunId' IS NULL
      AND to_timestamp((e.event->'meta'->>'ts')::float8 / 1000) > now() - interval '1 day'`;
  return row?.dollars ?? 0;
}

// ── The model, and what it costs ────────────────────────────────────────────────────────────────
const claude = aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema });
/** Dollars for a million tokens, from the price list of the provider. */
const PRICE = { input: 5, cachedInput: 0.5, output: 25 };

const model: ChatModel = {
  id: claude.id,
  async *stream(request, options) {
    for await (const part of claude.stream(request, options)) {
      if (part.type !== 'finish' || !part.usage) {
        yield part;
        continue;
      }
      const { inputTokens = 0, cacheReadTokens = 0, outputTokens = 0 } = part.usage;
      const dollars =
        (inputTokens - cacheReadTokens) * PRICE.input +
        cacheReadTokens * PRICE.cachedInput +
        outputTokens * PRICE.output;
      yield { ...part, usage: { ...part.usage, costUsd: dollars / 1_000_000 } };
    }
  },
};

// ── The agent ───────────────────────────────────────────────────────────────────────────────────
const support = LoopAgent.of('support', {
  model,
  system: 'You are the support agent of a book shop.',
  tools: [], // yours
  beforeModel: async (_request, { principal }) => {
    // When the database is down, the answer goes on.
    const dollars = principal ? await spentToday(principal.id).catch(() => 0) : 0;
    if (dollars >= 5) return { answer: 'That was all for today. Please come back tomorrow.' };
  },
});

// ── Logs and traces ─────────────────────────────────────────────────────────────────────────────
/** One line of JSON for each message. */
const log = (level: 'warn' | 'error') => (message: string, data?: unknown, about?: object) =>
  console.error(JSON.stringify({ level, message, ...about, data: data && inspect(data) }));

const path = '/tmp/traces';
const traces = withOtlpExport(
  new FsStructureStoreAdapter({ path }),
  new OtlpHttpExporter({ url: process.env.OTLP_TRACES_URL, serviceName: 'support' }),
);
const tracer = Tracer.from(
  TraceStore.of({
    structureStoreAdapter: traces,
    payloadStoreAdapter: new FsPayloadStoreAdapter({ path }),
  }),
);

// ── The network ─────────────────────────────────────────────────────────────────────────────────
const network = LoopAgent.network(support, {
  name: 'support', // the same on every server, and for good
  store,
  maxTokens: 2_000_000, // for one message, with all calls of the model that it takes
  maxCostUsd: 2,
  logger: { warn: log('warn'), error: log('error') },
  networkTracer: toM4trixTracer(tracer),
});

async function start() {
  const app = await network.start(); // rejects without the tables of the store
  process.on('SIGTERM', async () => {
    await app.stop({ drain: '20 seconds' }); // what takes longer goes on in another server
    await traces.drainExports();
    process.exit(0);
  });
  return app;
}

export const { GET, POST, DELETE } = chatEndpoint(start, {
  auth: async ({ request }) => {
    const user = await userOf(request);
    return user
      ? { allowed: true, principal: { id: user.id } }
      : { allowed: false, status: 401, message: 'Sign in first' };
  },
});
