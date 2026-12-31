# @m4trix/tracing

A lightweight tracing layer for LangGraph and LangChain-style applications. It stores trace
structure separately from large payloads so traces can be written locally, viewed from a mounted
Docker volume, or backed by custom storage adapters.

## Storage Model

```txt
LangGraph / LangChain-style run
            |
            v
        Tracer  (callback-shaped handler)
            |
            v
        TraceStore
        /        \
       v          v
StructureStoreAdapter    PayloadStoreAdapter
(small queryable rows)   (large JSON blobs, returns refs)
            ^
            |
        TraceViewerApi  (read + annotation writes)
```

- The structure store keeps trace summaries and per-run spans.
- The payload store keeps inputs, outputs, and event streams, returning opaque refs.
- The same `TraceStore` is used by the writer (`Tracer`) and reader (`TraceViewerApi`).

## Install

```sh
pnpm add @m4trix/tracing
```

The root entry has no runtime dependencies. The DynamoDB / S3 adapters live in the
`@m4trix/tracing/aws` entry and need the AWS SDK, which is an optional peer dependency:

```sh
pnpm add @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb @aws-sdk/client-s3
```

The sidecar CLI (`m4trix-tracing-sidecar`) bundles the AWS SDK and needs no extra install.

## Upgrading to 0.16

- **`toM4trixTracer` needs `@m4trix/core` 0.19.** Install both in one command, and
  `@m4trix/trace-viewer` 0.25 with them if you use it: npm refuses other combinations.
- **Traces are written while they go on,** every 5 seconds, not only when they are over.
  `flushIntervalMs` changes that; `Infinity` is what it was before.
- **One trace shows a run with all the runs that its agents begin,** and adds up what they cost. A
  detached run has a trace of its own.
- **A model call is counted once** when an agent both traces it and reports its usage.
- **A run that was stopped, or that moved to another server, is no error.** What was cut off in it is
  `cancelled`.

No storage migration is needed.

## Upgrading to 0.12

0.12 makes the tracer safe to run in production and records much more per run. No storage
migration is needed; older readers ignore the new fields.

- **The tracer never throws into your app.** `flush()` and every callback resolve even when the
  store is down. Failures go to the new `onError` option (default: `console.warn`) and to
  `tracer.stats()`. If you relied on `flush()` rejecting, use `onError` instead.
- **Traces flush on their own** once their last run ends, and failed flushes are retried with
  backoff. Pass `autoFlush: false` to keep the old explicit-only behaviour. Keep calling
  `await tracer.flush()` before a short-lived process exits.
- **Memory is bounded.** When the store cannot keep up, buffered traces are dropped (and reported)
  beyond `maxBufferedRuns` (default 10 000), finished ones waiting to be written first.
- **Payloads are capped** at `maxPayloadBytes` (default 4 MiB); larger ones are stored as a
  truncated preview. Payloads with cycles, BigInts, or Errors no longer fail to store.
- **Run tags are first-class** (`run.tags`, `trace.tags`) instead of `run.extra.tags`.
- **Errors carry more detail**: `stack`, HTTP `status`, `code`, and `cause`.
- **`toM4trixTracer` records a network run's context id as `sessionId`**, not `projectId`. Pass
  `toM4trixTracer(tracer, { projectId })` to set a project.
- **Sessions:** `sessionId` / `userId` in root metadata (and LangGraph's `thread_id`) are lifted
  onto the trace, like `projectId`.
- **Core:** `@m4trix/core` now guards every `NetworkTracer` hook (a failing tracer no longer fails
  the network) and starts a network run's trace under the run id of its start event.
- **Versions:** `toM4trixTracer` needs `@m4trix/core` 0.18 (the optional peer range is now
  `^0.18.0`; 0.11 declared `^0.7.0`, which npm rejects next to newer cores). Upgrade
  `@m4trix/trace-viewer` to 0.20 together with this release; it requires `@m4trix/tracing` 0.12 to
  show cancelled runs.

## Upgrading to 0.11

0.11 changes import paths and the DynamoDB item layout. Read this before upgrading anything that
writes to or reads from a shared trace table.

- **AWS adapters moved.** Import `DynamoStructureStoreAdapter`, `S3PayloadStoreAdapter` and the
  `resolve*OptionsFromEnv` helpers from `@m4trix/tracing/aws`. The AWS SDK is now an optional peer
  dependency: install `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb` and `@aws-sdk/client-s3`
  yourself if you use that entry.
- **Upgrade every writer and reader of a table together.** That means sidecars, trace viewers
  (`@m4trix/trace-viewer` 0.18 or later) and apps writing with the DynamoDB adapter directly.
  Annotations now live in their own attribute. Older versions replace whole items on write, which
  wipes annotations stored by 0.11, and they don't show annotations made with 0.11.
- **IAM.** DynamoDB writes now use `dynamodb:UpdateItem` instead of `dynamodb:PutItem`.
- **List shards (opt-in).** Enable `listShards` / `TRACE_DYNAMO_LIST_SHARDS` only once every reader
  runs 0.11, use the same value everywhere, and never lower it afterwards: traces in dropped shards
  stop appearing in lists.
- **Sidecar.**
  - It now deletes fully shipped traces from local disk after 5 minutes. Pass `--keep-shipped` to
    keep them.
  - The CLI file is now `dist/trace-shipper-cli.mjs`; the `m4trix-tracing-sidecar` command is
    unchanged.
  - The image runs as uid 1000, so it needs write access to the shared volume.
- **Rolling a sidecar back to 0.10 or earlier.** Traces in the middle of shipping can get stuck,
  because older sidecars expect a payload list in `.shipper/state.json` that 0.11 no longer writes.
  Drain first: stop the app, run the 0.11 sidecar once with `--once`, then roll back.

## Core Types

```ts
export type TraceAgentRef = {
  name: string;
  runId: string;
};

export type TraceRun = {
  schemaVersion: 1;
  writer?: string; // e.g. "@m4trix/tracing@0.13.0" (debugging only)
  traceId: string;
  runId: string;
  parentRunId?: string;
  type:
    | "agent" | "chain" | "llm" | "chat_model"
    | "tool" | "retriever" | "embedding"
    | "prompt" | "parser"
    | (string & {});
  name: string;
  agent?: TraceAgentRef; // owning agent resolved from ancestors or metadata.agent
  status: "running" | "success" | "error" | "cancelled";
  startTime: string;
  endTime?: string;
  latencyMs?: number;
  timeToFirstTokenMs?: number;
  model?: string; // the model that served the call
  provider?: string;
  tokens?: TraceTokens;
  costUsd?: number;
  error?: TraceError; // { message, type?, stack?, status?, code?, cause?: TraceError }
  tags?: string[];
  inputRef?: string;
  outputRef?: string;
  eventsRef?: string; // JSON array of { name, time, data } events
  truncated?: { input?: boolean; output?: boolean; events?: boolean };
  metadata?: Record<string, string | number | boolean>;
  annotation?: Record<string, unknown>;
  extra?: Record<string, unknown>;
};

// `cached` (cache reads) and `cacheCreation` (cache writes) are part of `input`;
// `reasoning` is part of `output` — as in the OpenTelemetry GenAI conventions.
export type TraceTokens = {
  input: number;
  output: number;
  cached?: number;
  cacheCreation?: number;
  reasoning?: number;
};

export type Trace = {
  schemaVersion: 1;
  writer?: string;
  traceId: string;
  rootRunId: string;
  projectId?: string;
  sessionId?: string; // one conversation / thread
  userId?: string;
  name: string;
  status: "running" | "success" | "error" | "cancelled";
  startTime: string;
  endTime?: string;
  latencyMs?: number;
  tokens?: TraceTokens; // summed over all runs
  costUsd?: number; // summed over all runs
  runCount: number;
  tags?: string[];
  hasTruncatedPayloads?: boolean; // true when any run payload exceeded maxPayloadBytes
  keep?: boolean; // true when pinned to outlive retention / TTL / lifecycle rules
  remoteParent?: { traceId: string; spanId: string; sampled: boolean }; // from traceparent
  metadata?: Record<string, string | number | boolean>;
  annotation?: Record<string, unknown>;
};
```

## Composition

```ts
import {
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  TraceStore,
  TraceViewerApi,
  Tracer,
} from "@m4trix/tracing";

const traceStore = TraceStore.of({
  structureStoreAdapter: new FsStructureStoreAdapter({ path: "./.traces" }),
  payloadStoreAdapter: new FsPayloadStoreAdapter({ path: "./.traces" }),
});

const tracer = Tracer.from(traceStore);
const traceViewerApi = TraceViewerApi.from(traceStore);
```

## Writing Traces

`Tracer` implements the common LangChain callback method names (`handleChainStart`,
`handleChainEnd`, `handleToolStart`, `handleToolEnd`, `handleLLMStart`, `handleLLMEnd`, error
handlers, and retriever handlers). It does not currently import LangChain at runtime, so it can be
used as a compatible callback-shaped object without forcing a LangChain dependency.

### LangGraph adapter

For an explicit LangGraph callback type, use `tracer.adapt(toLangGraph)`:

```ts
import { Tracer, toLangGraph } from "@m4trix/tracing";
// or: import { toLangGraph } from "@m4trix/tracing/adapters/langgraph";

const tracer = Tracer.from(traceStore);
const lgTracer = tracer.adapt(toLangGraph);

await graph.invoke(input, {
  callbacks: [lgTracer],
  metadata: { projectId: "my-app", env: "dev" },
});

await lgTracer.flush();
```

You can also pass `tracer` directly to `callbacks`; `adapt` only narrows the type and documents intent.

```ts
await graph.invoke(input, {
  callbacks: [tracer],
  metadata: { projectId: "my-app", env: "dev" },
});

await tracer.flush();
```

Always `await tracer.flush()` (or `await lgTracer.flush()` when using `adapt(toLangGraph)`) on short-lived processes before exit.

### What gets recorded

For every LangChain / LangGraph run the tracer records inputs and outputs (as payloads), timing,
status, tags and scalar metadata, and additionally:

- **Model calls:** the requested model and provider (from `invocation_params` and LangChain's
  `ls_provider` metadata), then the model that actually served the call; token usage from
  `usage_metadata` (cache reads/writes and reasoning tokens included) or the legacy `llmOutput`
  fields; time to first token for streamed calls.
- **Events:** `dispatchCustomEvent` events, agent actions, and text callbacks, stored per run.
- **Errors:** message, type, stack, HTTP status, code, and the `cause` chain.
- **Trace attributes:** `projectId`, `sessionId`, `userId`, and `traceparent` from the root run's
  metadata are lifted onto the trace. LangGraph's `configurable.thread_id` becomes the `sessionId`,
  so every turn of a conversation can be listed with `listTraces({ sessionId })`.

### Options

```ts
import { nameByAgent, priceTable, ratioSampler, Tracer } from "@m4trix/tracing";

const tracer = Tracer.from(traceStore, {
  onError: (failure) => logger.warn(failure.message, failure), // default: throttled console.warn
  sampler: ratioSampler(0.1), // keep 10% of traces
  redact: (payload, { kind, runType }) => scrubEmails(payload),
  maxPayloadBytes: 1024 * 1024, // default 4 MiB
  extractMediaBlobs: true, // default: extract base64 images/PDFs under _blobs/
  dedupePayloadParts: true, // default: deduplicate large repeated parts per trace
  minPartBytes: 1024, // default: minimum JSON bytes for part deduplication
  maxBufferedRuns: 10_000, // default
  maxEventsPerRun: 1_000, // default
  cost: priceTable({
    "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25 }, // USD per 1M tokens
    "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  }),
  nameRun: nameByAgent({
    fallback: (run) =>
      typeof run.metadata?.modelRole === "string"
        ? `${run.name} (${run.metadata.modelRole})`
        : undefined,
  }),
  defaultLabels: { source: "eval-suite" }, // seeded onto every root Trace.annotation
  autoFlush: true, // default
  flushIntervalMs: 5_000, // default: how often a trace that goes on is written
  storeTimeoutMs: 60_000, // default: how long to wait for one answer of the store
});
```

- **Never throws.** Callbacks and `flush()` always resolve. Storage, redaction, sampler, cost, and
  record-time label failures go to `onError` with a `kind` (`payload`, `redact`, `flush`, `dropped`,
  `hook`, `label`, `internal`) and are counted in `tracer.stats()`. The default handler warns at
  most once a minute per kind.
- **Traces that go on** are written every `flushIntervalMs`, with what is new in them. This much is
  lost when the process dies. `Infinity` writes a trace only when it has finished.
- **When another process goes on with a run,** start it there with `startRun({ runId, …, resumed:
  true })`: what the first one has stored is kept, and counts. What it had not ended is `cancelled`,
  with `extra.closeReason = "process_gone"`. A process that gives a run away ends it with
  `{ goesOnElsewhere: true }`. `toM4trixTracer` does both. All processes need the same trace store.
- **Outages.** A failed flush keeps its records and is retried after 1 s, doubling up to 30 s;
  traces finishing meanwhile join that retry instead of each hitting the store. A store that does
  not answer within `storeTimeoutMs` has failed too.
- **Bounded memory.** Runs are buffered until written. If more than `maxBufferedRuns` are buffered
  (the store is down or too slow), traces are dropped and reported as `dropped`: the oldest
  finished ones waiting to be written first, running ones only when that is not enough. Size the
  limit above your peak of concurrently running runs.
- **Redaction** runs on every input, output, event, and run `extra` payload before blob extraction
  and storage. If the redactor throws, the payload is dropped, never stored unredacted. Metadata is
  not redacted: keep it free of sensitive values.
- **Sampling** is decided once per trace, at its root run; a sampled-out trace costs no writes.
  `ratioSampler` hashes the OpenTelemetry trace id, so services sharing a trace through
  `traceparent` agree. `parentBasedSampler(root)` follows an upstream caller's decision, and
  sampled-out runs still hand out a `traceparent` (flagged unsampled) so downstream services can.
- **Cost** is computed per run from the served model and tokens, and summed per trace. The library
  ships no prices; `priceTable` matches a model by exact id or the longest prefix
  (`gpt-4o` covers `gpt-4o-2024-08-06`).
- **Automatic agent context & `nameByAgent`.** The tracer resolves each run's owning agent onto
  `run.agent` (`TraceAgentRef`: `{ name, runId }`):
  - **Tier 1 (explicit, nearest ancestor first):** the run itself when its own `metadata.agent`
    differs from the one it would inherit, else the nearest ancestor with `type: "agent"`, or
    `metadata.agent` resolved back to the originating ancestor that set it (or `run.metadata.agent`
    directly on leaf spans: `llm`, `chat_model`, `tool`, `retriever`, `embedding`, `prompt`,
    `parser`).
  - **Tier 2 (LangGraph fallback):** nearest compiled LangGraph graph (`CompiledStateGraph`,
    `CompiledGraph`, or `Pregel` under a `langgraph` namespace) with a non-generic/non-plumbing
    name, or the mounting `chain` node name when an unnamed `"LangGraph"` subgraph is mounted on a
    named node.
  - Pass `nameRun` (`(run: RunNameContext) => string | undefined`) to customize display names using
    `type`, `name`, `metadata`, `tags`, `model`, `provider`, immediate `parent` (`{ type, name,
    metadata? }`), and resolved `agent`. Use the opt-in `nameByAgent({ fallback?, types?,
    separator? })` helper (defaults: `types: ["llm", "chat_model"]`, `separator: " · "`) to prefix
    model runs with their agent name (e.g. `researcher · ChatBedrockConverse`) without duplicating
    prefixes.
- **Record-time labels (`defaultLabels`, `startRun({ labels })`, `toM4trixTracer({ labels })`).**
  Seed curation labels at capture time (see [Record-Time Labels](#record-time-labels) below).
  Invalid labels are dropped and reported through `onError` with `kind: "label"`.
- **Graceful shutdown (`tracer.close({ graceMs })`).** Call `await tracer.close({ graceMs: 5_000 })`
  on process shutdown to wait up to `graceMs` (default `0`) for in-flight runs to finish, end any
  remaining open runs as `cancelled` (with `extra.closeReason = "open_at_close"`), clear retry
  timers, and perform a final flush. Safe to call multiple times; runs started after closing are
  ignored.

`tracer.stats()` returns `{ activeTraces, bufferedRuns, pendingRuns, droppedTraces, droppedRuns,
droppedEvents, sampledOutTraces, failedFlushes, failedPayloads }`, which is useful as metrics.

### Capture Hygiene

Several safeguards run automatically during capture so traces stay compact, readable, and safe for
downstream fine-tuning:

- **Truncation markers (`truncated` / `hasTruncatedPayloads`).** When a serialized payload exceeds
  `maxPayloadBytes` (default 4 MiB) and is stored as a truncated preview, the tracer marks
  `run.truncated` (`{ input?: boolean, output?: boolean, events?: boolean }`) and sets
  `trace.hasTruncatedPayloads = true`. Filter via `listTraces({ hasTruncatedPayloads: false })` or
  inspect payloads with `isTruncatedPayload(value)`. Guarded dataset exports refuse truncated runs.
- **Automatic media blob extraction (`extractMediaBlobs`, default `true`).** Before size-checking
  payloads, base64 images (`image/*`) and PDFs (`application/pdf`) — from `data:` URLs, Anthropic
  base64 blocks, or Bedrock `bytes` blocks — are extracted into content-addressed blobs under
  `traces/<traceId>/payloads/_blobs/<sha256>.json` (`StoredMediaBlob`) and replaced with a compact
  `PayloadBlobRef` (`kind: "media"`). Redaction runs beforehand so blobs are never stored
  unredacted.
- **Per-trace content-addressed part deduplication (`dedupePayloadParts`, default `true`).** Large
  repeated structures (`tools`, `toolConfig`, `system`, and individual message objects at least
  `minPartBytes` bytes, default `1024`) are stored once per trace under `_blobs/<sha256>.json`
  (`kind: "part"`). `traceStore.getPayload(ref, { resolveBlobs?, inlineMedia? })` transparently
  resolves `kind: "part"` refs by default (`resolveBlobs: true`) and leaves `kind: "media"` refs as
  lightweight descriptors unless `inlineMedia: true` is passed.
- **LangChain `extraParams` sanitization.** Non-serializable `AbortSignal` fields (`signal` and
  `options.signal`) are stripped from `handleLLMStart` / `handleChatModelStart`, and duplicate
  `options.tools` entries are removed when `invocation_params.tools` or
  `invocation_params.toolConfig` is already present.
- **Retention pinning (`setTraceKeep`).** Pin curated traces so they outlive retention policies:
  ```ts
  await traceViewerApi.setTraceKeep({
    traceId,
    keep: true,
    author: "pascal",
    note: "Golden example for SFT",
  });
  ```
  `setTraceKeep` sets `trace.keep = true`, logs an audit history entry (`kind: "keep"`), removes the
  DynamoDB TTL attribute (`expiresAt` by default) from the trace and all its run items (restoring it
  when unpinned), and updates the `m4trix-keep` S3 object tag from its write-time default
  `m4trix-keep=false` to `m4trix-keep=true` (preserving any other user tags) across all run
  payloads, corrections, and referenced `_blobs/` objects. Configure an S3 lifecycle expiration rule
  matching the payload prefix and tag `m4trix-keep=false` so pinned traces are automatically spared.
  Use `bulkSetTraceKeep({ traceIds, keep, author?, note? })` to pin or unpin multiple traces with
  bounded concurrency, and filter pinned traces with `listTraces({ keep: true })`.

### Schema Versioning & Read-Time Upcasting

Every `Trace` and `TraceRun` carries `schemaVersion` (currently `CURRENT_SCHEMA_VERSION = 1`) and a
diagnostic `writer` string (`TRACING_WRITER`). Stored records remain immutable facts in the version
they were written in; readers project older versions forward in memory via pure step-by-step
upcasters (`upcastTrace`, `tryUpcastTrace`, `upcastRun`, `tryUpcastRun`, `runUpcastChain`).

If a reader or writer encounters a record written with a newer `schemaVersion` than it supports:

- Direct reads (`getTrace`) and write guards (refusing to overwrite a newer-schema item in DynamoDB)
  throw `UnsupportedSchemaVersionError` (checkable with `isUnsupportedSchemaVersionError`).
- `listTraces` skips incompatible traces, invokes the adapter's optional `onIncompatibleItem`
  callback, and reports `skippedIncompatibleCount` on the returned `ListTracesResult`.

### Tracing your own code

`startRun` traces anything, not only LangChain. A run without a parent starts a new trace:

```ts
const request = tracer.startRun({
  type: "chain",
  name: "POST /chat",
  input: body,
  sessionId: body.conversationId,
  userId: user.id,
  traceparent: req.headers.traceparent, // continue the caller's trace
});
const call = tracer.startRun({ type: "tool", name: "crm.lookup", parentRunId: request.runId });
await fetch(url, { headers: { traceparent: call.traceparent() ?? "" } }); // propagate downstream
call.addEvent("cache_miss", { key });
await call.end({ output: customer });

// Nest a LangGraph call under the request span:
await graph.invoke(input, { callbacks: [tracer.childOf(request.runId)] });

await request.end({ output: reply }); // or request.end({ error })
```

### Cross-service LangGraph traces (`RemoteGraph`)

Inside a LangGraph node, call `tracer.traceparentFromConfig(config)` (or the standalone
`traceparentFromConfig(tracer, config)` helper) and pass it downstream via `metadata.traceparent`.
The callee's root run automatically lifts `metadata.traceparent` into `Trace.remoteParent`:

```ts
const graph = new StateGraph(State)
  .addNode("call_worker", async (state, config) => {
    const traceparent = tracer.traceparentFromConfig(config);
    return remoteGraph.invoke(state, {
      metadata: traceparent ? { traceparent } : undefined,
    });
  })
  .addEdge(START, "call_worker")
  .addEdge("call_worker", END)
  .compile();
```

### m4trix agent networks

```ts
import { toM4trixTracer } from "@m4trix/tracing";

const network = AgentNetwork.setup(setup, {
  networkTracer: toM4trixTracer(tracer, {
    name: "support-bot",
    projectId: "support",
    labels: { source: "prod-network" }, // optional record-time root labels
  }),
});
```

Each network run becomes a trace whose `sessionId` is the run's context id. Agent invocations
nest under it (with the triggering event as input), spans started through the agent's `tracing`
scope nest under the agent (LLM spans read usage and model from their output message), and
published events are recorded on the run (`captureEvents: false` turns that off). With
`captureUser: true` the `id` of the run's principal is the trace's `userId`. Inside an agent,
`tracer.childOf(tracing.runId)` nests LangChain calls under the agent span. A run an agent begins with
`run` or `start` is no trace of its own: it nests under the invocation that began it, so one trace
shows the whole tree and its cost (its own context id is in `metadata.contextId`). A run cancelled by
the client (and the agent invocations it aborted) ends with status `cancelled`, not `error`; call
`tracer.endRun(runId, { cancelled: true })` to do the same for your own runs.

## Reading Traces

```ts
await traceViewerApi.listTraces({ projectId: "my-app", limit: 25 });
await traceViewerApi.getTrace(traceId);      // { trace, runs } | null
await traceViewerApi.getTraceTree(traceId);  // { trace, root: TraceRunNode } | null
await traceViewerApi.getPayload(ref);        // resolves JSON payload refs (and part blobs)
await traceViewerApi.getPayload(ref, { inlineMedia: true }); // also inline media blobs
await traceViewerApi.listTraces({
  sessionId: "thread-1", // also: userId, tags, labels, hasTruncatedPayloads, keep, minLatencyMs, minCostUsd
  labels: { pii: "freeOfPII", quality: null }, // null matches traces with no explicit label in that group
});
await traceViewerApi.getTraceExample(traceId); // root input/output, tags, metadata, scores

// Post-hoc review annotations (deep-merge by default)
await traceViewerApi.patchTraceAnnotation({
  traceId,
  annotation: { review: { status: "needs-followup", author: "pascal" } },
});
await traceViewerApi.patchRunAnnotation({
  traceId,
  runId,
  annotation: { note: "tool returned empty payload" },
  merge: false, // replace entire run annotation
});
```

## Annotations

`annotation` is a first-class JSON object on `Trace` and `TraceRun`, separate from scalar
`metadata` captured during execution. Use it for human review notes, labels, or workflow state
after a trace completes.

- `patchTraceAnnotation({ traceId, annotation, merge? })` — deep-merge by default
- `patchRunAnnotation({ traceId, runId, annotation, merge? })` — deep-merge by default
- `merge: false` replaces the whole annotation; `{}` with `merge: false` clears it

Annotations are owned by the patch APIs. `upsertTrace` / `upsertRun` / `upsertRunBatch` calls that
omit `annotation` keep the stored one, so the tracer flushing a still-running trace (or the sidecar
re-shipping it) never wipes a review. Record-time tracer seed annotations (built by
`buildRecordTimeAnnotation` with `author: "tracer"` and `tracer:label:<group>` history entries)
merge **set-if-absent** per label group so existing reviews and `addCorrection`'s `pii: "unreviewed"`
reset are never overwritten. Passing a non-seed `annotation` to an upsert explicitly replaces it.

Concurrent edits do not overwrite each other: the filesystem adapter serializes writes per trace
within a process, and the DynamoDB adapter uses version-checked conditional updates with retries.

## Scores

Scores are named judgements of a trace or one of its runs: a number, a pass/fail, or a label.

```ts
await traceViewerApi.score({
  traceId,
  name: "helpfulness",
  value: 0.8, // number | boolean | string
  source: "llm_judge", // "human" | "llm_judge" | "eval" | "heuristic" | any string
  comment: "Answered, but verbose",
});
await traceViewerApi.score({ traceId, runId, name: "relevant", value: false, source: "human" });

readScores(trace.annotation); // { helpfulness: { value, source, comment, createdAt } }
```

Scores live in the annotation under `scores.<name>`, written as atomic patches: scores with
different names never overwrite each other, and scoring the same name again replaces it. That
needs no adapter support, so it works with every structure store.

Together with `getTraceExample`, this closes the loop with evaluations: turn production traces
into test cases (e.g. with `@m4trix/evals`' `TestCase.describe({ input: example.input, ... })`)
and write eval results back to the traces they came from.

## Fine-Tuning Curation

`@m4trix/tracing` includes an end-to-end curation layer built on top of `TraceStore` and
`TraceViewerApi`: structured per-project tag groups with a mandatory `pii` gate, atomic trace/run
labeling with concurrent-safe audit history, human output corrections, provider-neutral `ModelCall`
extraction, and guarded JSONL dataset export.

### Structured Tag Groups & Built-in `pii`

Each project maintains a versioned list of tag group definitions (`ProjectTagGroupsConfig`, stored
per `projectId`, defaulting to `DEFAULT_PROJECT_ID = "_default"`). Every project always has the
built-in, immutable `pii` group (`BUILTIN_PII_TAG_GROUP`):

- **`pii` values:** `"unreviewed"` (default when unset), `"freeOfPII"`, `"containsPII"`,
  `"redacted"` (`multiple: false`, `builtIn: true`).
- Export guards only allow `"freeOfPII"` or `"redacted"` (`EXPORT_ALLOWED_PII_LABELS`,
  `isExportSafePii`).

```ts
// Read current config (returns a v0 default containing built-in `pii` if none saved yet)
const current = await traceViewerApi.getProjectTagGroups("support-agent");

// Save custom tag groups (bumps monotonic `version`; built-in `pii` is always kept first)
const updated = await traceViewerApi.putProjectTagGroups({
  projectId: "support-agent",
  updatedBy: "pascal",
  groups: [
    { name: "quality", values: ["good", "needs_fix", "bad"], description: "Response quality" },
    { name: "split", values: ["train", "val", "test"] },
    { name: "issue", values: ["hallucination", "wrong_tool", "tone"], multiple: true },
  ],
});
```

An empty `values: []` array defines a free-text group that accepts any non-empty string. Helper
functions `ensureBuiltInTagGroups`, `validateTagGroupsConfig`, `effectiveLabel`, and
`isExportSafePii` are exported for custom tooling.

In sidecar deployments, `ProjectTagGroupsConfig` is owned by the hosted destination store (such as
DynamoDB) and is **not** shipped from ephemeral local sidecar volumes. Undeclared custom labels
seeded at record time still ship cleanly and validate lazily whenever the tracer's store supports
`getProjectTagGroups`.

### Record-Time Labels

Seed curation labels directly during capture with `Tracer.from(store, { defaultLabels })`,
`tracer.startRun({ labels })`, or `toM4trixTracer(tracer, { labels })`:

```ts
const tracer = Tracer.from(traceStore, {
  defaultLabels: { source: "eval-suite", split: "test" },
});

const root = tracer.startRun({
  type: "chain",
  name: "eval-case-42",
  // Root labels merge with `defaultLabels` and land on `Trace.annotation` only
  // (not duplicated on `rootRun.annotation`). Pass `null`, `""`, or `[]` to suppress a default key.
  labels: { split: "val", source: null },
});

const child = tracer.startRun({
  type: "llm",
  name: "grader",
  parentRunId: root.runId,
  // Child run labels land on `TraceRun.annotation`.
  labels: { quality: "good" },
});
```

- **Set-if-absent across FS, DynamoDB, and the sidecar:** Every tracer-seeded label writes a
  deterministic `tracer:label:<group>` history entry (`author: "tracer"`). `FsStructureStoreAdapter`,
  `DynamoStructureStoreAdapter`, and the sidecar's `replicateOnce` (which ships **only**
  tracer-seeded pairs extracted via `extractRecordTimeAnnotation`) merge each group only when absent
  in the destination store, so human reviews and `addCorrection`'s `pii: "unreviewed"` reset are
  never overwritten.
- **PII safety guidance:** Only set `pii: "freeOfPII"` at record time for synthetic, fixture, or
  non-user traffic guaranteed to contain no personal data. Only set `pii: "redacted"` when a
  verified `redact` hook is enabled on the tracer. Never apply `pii: "freeOfPII"` globally to live
  user traffic — leave `pii` unset (`"unreviewed"`) so human reviewers gate exports.

### Labeling, Filtering & Audit History

Labels live under `annotation.labels.<group>` and are written atomically via `label` and
`bulkLabel`, validated against the project's configured tag groups (always enforcing built-in
`pii`):

```ts
import { readAnnotationHistory, readLabels } from "@m4trix/tracing";

// Label a trace (pass `runId` to label a specific run instead)
await traceViewerApi.label({
  traceId,
  group: "pii",
  value: "freeOfPII",
  author: "pascal",
  note: "Verified no customer emails or phone numbers",
});

// Clear a label with `null`
await traceViewerApi.label({ traceId, runId, group: "issue", value: null, author: "pascal" });

// Apply one label across multiple traces (preserves input order)
await traceViewerApi.bulkLabel({
  traceIds: [traceA, traceB],
  group: "split",
  value: "train",
  author: "pascal",
});

// Filter traces by labels (entries combine with AND; `null` matches unlabeled in that group)
const unreviewed = await traceViewerApi.listTraces({
  projectId: "support-agent",
  labels: { pii: "unreviewed", quality: null },
  hasTruncatedPayloads: false,
});

// Inspect labels and concurrent-safe audit history
const record = await traceViewerApi.getTrace(traceId);
const labels = readLabels(record?.trace.annotation);
const history = readAnnotationHistory(record?.trace.annotation);
// Each AnnotationHistoryEntry: { id, kind: "label" | "score" | "correction" | "keep",
//   target, oldValue, newValue, author?, note?, timestamp }
```

Audit history is stored under `annotation.history` as a plain object map keyed by unique entry `id`,
so deep-merge patches from concurrent reviewers never drop entries. `label`, `bulkLabel`, `score`,
`addCorrection`, and `setTraceKeep` all append history entries automatically; `readAnnotationHistory`
returns them sorted ascending by `timestamp` then `id`.

### Run-Level Corrections

Attach a human-corrected output to any model run with `addCorrection`:

```ts
import { readCorrection } from "@m4trix/tracing";

const correction = await traceViewerApi.addCorrection({
  traceId,
  runId,
  output: {
    text: "Your refund has been initiated and will appear within 3–5 business days.",
    toolCalls: [{ id: "call_1", name: "issue_refund", args: { orderId: "ord_123" } }],
  },
  author: "pascal",
  note: "Fixed tool arguments and shortened response",
});

// Correction payload is stored at `traces/<traceId>/payloads/<runId>/correction-<id>.json`
// and referenced by `readCorrection(run.annotation)`.
```

Writing a correction automatically resets the run's `annotation.labels.pii` to `"unreviewed"` (and
logs both a `"correction"` entry and, when the prior effective `pii` was not `"unreviewed"`, a
`"label"` PII-reset entry in `annotation.history`). Because human edits could introduce new PII,
the run must be explicitly re-reviewed before it becomes eligible for dataset export.

### Neutral `ModelCall` Extraction

`getModelCall`, `getModelCallsForTrace`, and the standalone `extractModelCall` normalize `llm` and
`chat_model` runs from OpenAI, Anthropic, Amazon Bedrock Converse, and LangChain shapes into a
single provider-neutral `ModelCall` record:

```ts
import { extractModelCall } from "@m4trix/tracing";

// Via TraceViewerApi
const call = await traceViewerApi.getModelCall(traceId, runId, {
  includeToolOutputs: true, // default: true — join downstream tool runs by toolCallId
  inlineMedia: false,       // default: false — keep media as blobRef unless inlined
});
const allCalls = await traceViewerApi.getModelCallsForTrace(traceId);

// Or directly from a TraceRecord + PayloadStoreAdapter
const standalone = await extractModelCall(record, runId, payloadStore);
```

What extraction handles automatically:

- **Streaming chunk merging:** merges consecutive LangChain `*MessageChunk` entries and assembles
  fragmented `tool_call_chunks`.
- **Cache-point stripping:** drops provider cache control markers such as Bedrock `cachePoint`
  entries in `toolConfig.tools` and content blocks.
- **Canonical hashing:** computes SHA-256 `systemPromptHash` (for grouping by prompt version) and
  `inputHash` (over `{ system, messages, tools }` for duplicate detection).
- **Blob resolution:** resolves `kind: "part"` blobs transparently; keeps `kind: "media"` blobs as
  `blobRef` unless `inlineMedia: true`.
- **Tool-call-to-result joins:** matches each emitted tool call against downstream `tool` runs in
  the trace by `toolCallId` and attaches status, latency, output, and error under `call.toolResults`.
- **Run & agent context:** populates `runName`, `metadata`, `tags`, `agent` (falling back to
  `inferAgentFromRuns` for historical traces), and `path` (root-to-parent display path via
  `buildRunPath`).
- **Merged labels & corrections:** merges trace + run labels (run overrides trace, defaulting `pii`
  to `"unreviewed"`) and loads `call.correction.output` when present.

### Guarded JSONL Dataset Export & Overview

Use `computeDatasetOverview` to audit dataset readiness before exporting, `filterModelCalls` to
slice calls by agent/run/tag/metadata/label, and `exportDataset` to produce training JSONL with a
verifiable SHA-256 provenance manifest:

```ts
import {
  computeDatasetOverview,
  DatasetExportGuardError,
  exportDataset,
  filterModelCalls,
} from "@m4trix/tracing";

const overview = computeDatasetOverview(calls);
// { totalCalls, exportEligibleCalls, truncatedCalls, correctedCalls,
//   duplicateInputCount, duplicateInputGroups, tokens, byLabel, byAgent }

try {
  const { jsonl, lines, manifest } = exportDataset(calls, {
    format: "openai-sft-jsonl", // "neutral-jsonl" | "openai-sft-jsonl" | "anthropic-sft-jsonl"
                                // | "bedrock-sft-jsonl" | "preference-jsonl"
    useCorrection: true,        // default: true — use correction.output as target in SFT formats
    skipIneligible: false,      // default: false — throw DatasetExportGuardError on violations
    filter: {
      // Call-level predicates applied before eligibility guards (AND):
      agent: "researcher", // string | string[] | null (`null` = no agent)
      runName: "researcher · ChatBedrockConverse", // string | string[]
      tags: ["model:main"], // string | string[]
      metadata: { env: "prod" }, // or flat `"metadata.env": "prod"`
      labels: { pii: "freeOfPII", quality: "good" },
      // Provenance-only keys pass through into `manifest.filter`:
      projectId: "support-agent",
    },
  });
  // manifest: { exportedAt, format, filter?, recordCount, skippedCount, skipped,
  //   traceIds, runIds, labelSnapshot, byAgent, sha256 }
} catch (error) {
  if (error instanceof DatasetExportGuardError) {
    console.error(error.reasons, error.rejections);
  }
}
```

Hard export guards:

- **PII guard (`pii_not_approved`):** refuses any call whose effective `pii` label is not
  `"freeOfPII"` or `"redacted"`.
- **Truncation guard (`truncated`):** refuses any call with `truncated: true`.
- **Preference guard (`missing_correction`):** for `"preference-jsonl"`, requires
  `call.correction?.output` so each line carries a `{ chosen, rejected }` pair (corrected vs.
  original output).

Set `skipIneligible: true` to omit violating calls and record them in `manifest.skipped` instead of
throwing `DatasetExportGuardError`.

## Filesystem Adapters

The bundled filesystem adapters write under one configurable directory:

```txt
.traces/
  projects/
    {projectId}/
      tag-groups.json
  traces/
    {traceId}/
      trace.json
      runs.ndjson
      payloads/
        _blobs/
          {sha256}.json
        {runId}/
          input.json
          output.json
          events.json
          correction-{id}.json
```

`FsStructureStoreAdapter.listTraces` scans `traces/*/trace.json`, applies simple filters, and
returns traces newest-first. It is suitable for local development and small datasets.

`FsPayloadStoreAdapter` returns refs relative to the configured root, for example
`traces/{traceId}/payloads/{runId}/input.json`. JSON refs can be resolved with
`TraceViewerApi.getPayload(ref)`. Stream refs can be written and read directly through
`putStream`/`getStream`.

## AWS Adapters

For hosted storage, compose DynamoDB (structure) + S3 (payloads):

```ts
import { TraceStore } from "@m4trix/tracing";
import {
  DynamoStructureStoreAdapter,
  S3PayloadStoreAdapter,
  resolveDynamoStructureStoreOptionsFromEnv,
  resolveS3PayloadStoreOptionsFromEnv,
} from "@m4trix/tracing/aws";

const traceStore = TraceStore.of({
  structureStoreAdapter: new DynamoStructureStoreAdapter(
    resolveDynamoStructureStoreOptionsFromEnv(),
  ),
  payloadStoreAdapter: new S3PayloadStoreAdapter(
    resolveS3PayloadStoreOptionsFromEnv(),
  ),
});
```

Environment variables:

| Variable | Purpose |
|----------|---------|
| `TRACE_DYNAMO_TABLE` | DynamoDB table name |
| `TRACE_S3_BUCKET` | S3 bucket for payloads |
| `TRACE_S3_PREFIX` | Optional key prefix (default: none) |
| `AWS_REGION` | AWS region |
| `AWS_ENDPOINT_URL` | Optional (LocalStack) |
| `TRACE_S3_FORCE_PATH_STYLE` | Optional `true` / `false`; defaults to `true` when a custom endpoint is set |
| `TRACE_DYNAMO_LIST_SHARDS` | Optional; spread trace list writes over N partitions (default `1`) |
| `TRACE_DYNAMO_PROJECT_INDEX` | Optional; name of the per-project GSI (see below) |
| `TRACE_DYNAMO_TTL_SECONDS` | Optional; expire items this long after their trace / run started |
| `TRACE_DYNAMO_TTL_ATTRIBUTE` | Optional; TTL attribute name (default `expiresAt`) |

DynamoDB table schema (single-table):

| Attribute | Key | Notes |
|-----------|-----|-------|
| `pk` | partition | `traceId` (or `PROJECT#<projectId>` for project config items) |
| `sk` | sort | `TRACE`, `RUN#<runId>`, or `CONFIG#TAG_GROUPS` |
| `listPk` | GSI `byStartTime` PK | `PROJECT#_all`, or `PROJECT#_all#<n>` with list shards |
| `listSk` | GSI `byStartTime` SK (and optional project GSI SK) | trace `startTime` (ISO) |
| `projectPk` | optional project GSI PK | `PROJECT#<projectId>` on trace items with a project |
| `trace` / `run` | — | trace / run documents, without `annotation` |
| `annotation` | — | review annotation (patch APIs) and set-if-absent record-time tracer label seeds |
| `annotationVersion` | — | optimistic-concurrency counter for annotation patches |
| `keep` | — | `true` when pinned via `setTraceKeep` (removes TTL attribute) |
| `tagGroups` | — | `ProjectTagGroupsConfig` stored on `CONFIG#TAG_GROUPS` items |

Listing reads the `byStartTime` index newest first and narrows `startAfter` / `startBefore` with a
key condition on `listSk`. Two opt-in settings help at higher volume:

- **List shards** (`listShards` / `TRACE_DYNAMO_LIST_SHARDS`): every trace write lands on the
  single `PROJECT#_all` key by default, which becomes a hot partition at high trace rates. With N
  shards, writes spread over `PROJECT#_all#0..N-1`, and listing queries each shard (plus the
  unsharded key, so older traces stay listed) and merges them. Writers (app or sidecar) and readers
  (viewer) must use the same value.
- **Project index** (`projectIndexName` / `TRACE_DYNAMO_PROJECT_INDEX`): without it, a `projectId`
  query filters the global list. Add a GSI with partition key `projectPk` and sort key `listSk`
  and set its name to query one project directly. `projectPk` is written on every trace upsert, so
  traces written before upgrading only appear in it once they are written again.

**Retention & `keep`:** with `ttlSeconds` / `TRACE_DYNAMO_TTL_SECONDS`, every item gets an
epoch-seconds `expiresAt` attribute counted from its start time (re-shipping never extends it, and
never re-adds `expiresAt` to pinned items). Enable DynamoDB TTL on that attribute. In S3, every new
object is written with tag `m4trix-keep=false`. Because S3 lifecycle rules can only **include**
objects matching a tag filter (never exclude by tag), configure your S3 lifecycle expiration rule to
match your payload prefix **and** tag `m4trix-keep=false`. Pinning a trace with
`setTraceKeep({ traceId, keep: true })` removes the TTL attribute from the trace and all of its runs
in DynamoDB, and updates `m4trix-keep` to `true` (preserving any other existing object tags) on
every payload, correction, and referenced `_blobs/` object so the lifecycle rule no longer matches
them; unpinning sets `m4trix-keep=false` again.

`sessionId`, `userId`, `tags`, `labels`, `hasTruncatedPayloads`, `keep`, `minLatencyMs`, and
`minCostUsd` list queries are filters on the start-time index, so they read through the time range:
narrow with `startAfter` / `startBefore`.

Required IAM actions on the table and its indexes: `dynamodb:UpdateItem` (trace/run upserts,
annotation patches, keep toggles), `dynamodb:PutItem` (project tag groups), `dynamodb:GetItem`, and
`dynamodb:Query` (reads). On S3: `s3:PutObject`, `s3:GetObject`, `s3:GetObjectTagging`, and
`s3:PutObjectTagging` (required for the write-time `m4trix-keep=false` tag and `setTraceKeep`).

`getTrace` follows query pagination, so traces larger than one 1 MB query page come back complete.
Items written by 0.8.0 kept `annotation` inside `trace` / `run`; they are still read, and the next
patch moves the annotation to the top-level attribute.

Payload refs remain logical paths like `traces/{traceId}/payloads/{runId}/input.json`.

## OpenTelemetry

`@m4trix/tracing/otel` exports traces to any OTLP/HTTP backend (an OpenTelemetry Collector, Jaeger,
Honeycomb, Datadog, Grafana Tempo...) following the GenAI semantic conventions: `chat {model}`,
`execute_tool {name}`, `invoke_agent {name}` spans with `gen_ai.usage.*` tokens (including cache and
reasoning), `gen_ai.request.model`, `gen_ai.provider.name`, `gen_ai.agent.name` (on both
`type: "agent"` runs and child runs carrying `run.agent`), `gen_ai.conversation.id` (the session),
time to first chunk, error status, and scores as `gen_ai.evaluation.result` events. It needs no
OpenTelemetry SDK. Payload contents (prompts and outputs) are not exported.

```ts
import { OtlpHttpExporter, withOtlpExport } from "@m4trix/tracing/otel";

const structureStoreAdapter = withOtlpExport(
  new FsStructureStoreAdapter({ path: "./.traces" }),
  new OtlpHttpExporter({ url: "http://localhost:4318/v1/traces", serviceName: "support-api" }),
);
const traceStore = TraceStore.of({
  structureStoreAdapter,
  payloadStoreAdapter: new FsPayloadStoreAdapter({ path: "./.traces" }),
});

// On shutdown:
await tracer.flush();
await structureStoreAdapter.drainExports();
```

`withOtlpExport` wraps any structure store and exports each trace once it is written finished,
with no run still running. Exports run in the background (4 at a time, up to 1 000 queued), so a
slow or unreachable backend never slows down tracing; await `drainExports()` before the process
exits. Failures go to its `onError` and never fail the write; a trace whose export failed
or was skipped is exported if it is written again. `toOtlpTraceRequest(records, { serviceName })`
gives the raw OTLP/JSON for custom transports.

Traces that continue a `traceparent` join the caller's OpenTelemetry trace, and
`tracer.traceparent(runId)` / `run.traceparent()` propagates the trace to services you call.

## Trace Sidecar (filesystem → AWS)

For production deployments, write traces locally with the filesystem adapters and run
`m4trix-tracing-sidecar` in a companion container to replicate payloads to S3 and structure to
DynamoDB. The app avoids network latency and AWS credentials; the sidecar handles upload,
ordering, and cleanup.

```txt
App (FsStructure + FsPayload)  →  shared volume (/traces)
Sidecar (m4trix-tracing-sidecar)  →  S3 + DynamoDB
```

Replication order: **payloads and `_blobs/` first**, then **structure** (`trace.json`,
`runs.ndjson`) once none of the referenced payloads or content-addressed blobs is still waiting on
local disk. Local payload and blob files are deleted after a successful S3 put, so a payload is
pending exactly while its file exists. Structure progress (last shipped mtime per file) is tracked
in `{root}/.shipper/state.json` (sidecar-owned, written atomically); an unreadable state file just
causes a safe re-ship.

Failure handling:

- A failing item (S3/DynamoDB error, malformed file) is logged and retried on the next pass; it
  never blocks other traces, and an interrupted pass never strands a trace.
- A trace that goes on is shipped again whenever it has changed, which is every 5 seconds with the
  defaults of the tracer. A run of it that has ended is sent only once.
- Post-hoc local annotations are not shipped — review edits belong to the hosted store and survive
  re-shipping. Tracer-seeded record-time labels (`extractRecordTimeAnnotation`, `author: "tracer"`,
  deterministic `tracer:label:<group>` history entries) **are** shipped by `replicateOnce` and
  merged set-if-absent at the destination so they never overwrite human reviews or `addCorrection`'s
  `pii: "unreviewed"` reset. `ProjectTagGroupsConfig` is owned by the hosted store and is not
  shipped from ephemeral sidecar volumes.
- Fully shipped traces are deleted from local disk once idle for `--retain` (default `5m`), so the
  shared volume does not fill up. Traces still marked running (e.g. the app crashed mid-trace) wait
  for `--retain-running` (default `24h`). Folders mid-write, with payloads left, or with files the
  sidecar does not know are kept. Use `--keep-shipped` to keep everything.
- On `SIGTERM` / `SIGINT` the sidecar stops polling, makes one final pass, then exits. Make sure it
  outlives the app container (for example a Kubernetes native sidecar: an init container with
  `restartPolicy: Always`) so traces flushed during app shutdown are still shipped.

### CLI

After `pnpm --filter @m4trix/tracing build`:

```sh
TRACE_DYNAMO_TABLE=traces \
TRACE_S3_BUCKET=my-payloads \
AWS_REGION=us-east-1 \
  m4trix-tracing-sidecar --root ./.traces --once
```

Flags:

| Flag | Default | Purpose |
|------|---------|---------|
| `--root <dir>` | `TRACE_ROOT` or `/traces` | Local trace root |
| `--interval <dur>` | `2s` | Poll interval (`500ms`, `2s`, `1m`) |
| `--once` | off | Single replication pass, then exit (non-zero exit if any item failed) |
| `--retain <dur>` | `5m` | Delete finished, fully shipped traces locally once idle this long (`0` = right away) |
| `--retain-running <dur>` | `24h` | Same for traces never marked finished |
| `--keep-shipped` | off | Never delete shipped traces from local disk |

Uses the same env vars as the AWS adapters (`TRACE_DYNAMO_TABLE`, `TRACE_S3_BUCKET`, etc.). Set
`OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, plus optional
`OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_SERVICE_NAME`) to also export every shipped, finished trace
over OTLP, with no change to the app.

### Docker

Image: `ghcr.io/pascal-lohscheidt/m4trix-tracing-sidecar`, for `linux/amd64` and `linux/arm64`.
Every `@m4trix/tracing` release publishes a tag with its version (e.g. `:0.12.0`); `:latest` is
the newest release. Pin the version that matches the `@m4trix/tracing` your app uses. Each image is
scanned for vulnerabilities before it is published. `/app/trace-shipper-cli.cdx.json` (also in the
npm package's `dist/`) is a CycloneDX SBOM of the npm packages bundled into the CLI, so your own
scanners see them too.

Build from the repository root:

```sh
docker build -f packages/tracing/Dockerfile -t m4trix-tracing-sidecar .
```

Run with a shared traces volume:

```sh
docker run --rm \
  -v /path/to/traces:/traces \
  -e TRACE_DYNAMO_TABLE \
  -e TRACE_S3_BUCKET \
  -e AWS_REGION \
  ghcr.io/pascal-lohscheidt/m4trix-tracing-sidecar:latest
```

Mount the same volume in your application container at `/traces` and point both processes at
that path (`FsStructureStoreAdapter` / `FsPayloadStoreAdapter` with `path: "/traces"`).

The image runs Node 24 as the non-root `node` user (uid 1000) and contains only the bundled CLI (no npm, npx, corepack or yarn).
The sidecar deletes shipped files, so it needs write access to what the app writes: run both
containers with the same user / group, or set a shared `fsGroup` in Kubernetes.

## Adapter Interfaces

```ts
export type StructureStoreAdapter = {
  upsertTrace(trace: Trace): Promise<void>;
  upsertRun(run: TraceRun): Promise<void>;
  upsertRunBatch?(runs: TraceRun[]): Promise<void>;
  getTrace(traceId: string): Promise<{ trace: Trace; runs: TraceRun[] } | null>;
  listTraces(query?: {
    projectId?: string;
    sessionId?: string;
    userId?: string;
    status?: Trace["status"];
    tags?: string[];
    labels?: Record<string, string | string[] | null>;
    hasTruncatedPayloads?: boolean;
    keep?: boolean;
    minLatencyMs?: number;
    minCostUsd?: number;
    startAfter?: string;
    startBefore?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ traces: Trace[]; nextCursor?: string; skippedIncompatibleCount?: number }>;
  patchTraceAnnotation(input: {
    traceId: string;
    annotation: Record<string, unknown>;
    merge?: boolean;
  }): Promise<Trace | null>;
  patchRunAnnotation(input: {
    traceId: string;
    runId: string;
    annotation: Record<string, unknown>;
    merge?: boolean;
  }): Promise<TraceRun | null>;
  getProjectTagGroups?(projectId: string): Promise<ProjectTagGroupsConfig | null>;
  putProjectTagGroups?(config: ProjectTagGroupsConfig): Promise<ProjectTagGroupsConfig>;
  setTraceKeep?(input: { traceId: string; keep: boolean }): Promise<Trace | null>;
};

export type PayloadStoreAdapter = {
  putJson(path: string, value: unknown): Promise<string>;
  getJson<T = unknown>(ref: string): Promise<T>;
  putStream?(path: string, body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<string>;
  getStream?(ref: string): Promise<ReadableStream<Uint8Array>>;
  setKeepTag?(ref: string, keep: boolean): Promise<void>;
};
```

## Out of Scope

- Rate limiting (sampling is supported).
- Redacting metadata and error messages (payload redaction is supported).
- Multi-tenant auth and authorization in the viewer.
- Retention for the filesystem adapters outside the sidecar.
- Production-scale querying in the filesystem structure adapter.
