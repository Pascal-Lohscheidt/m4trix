# @m4trix/trace-viewer

Filesystem-backed **trace viewer** for [`@m4trix/tracing`](https://github.com/Pascal-Lohscheidt/m4trix): a small HTTP server with a **tRPC** API (`/trpc`) and a **Vite + React + Tailwind** UI.

## CLI

From the **repo root** (after `pnpm install`, which links this package’s bin):

```bash
pnpm exec m4trix-trace-viewer --adapter fs --path ./tmp/tracing-example --port 4319
```

If `pnpm exec` still can’t find the command, run it via the workspace filter:

```bash
pnpm --filter @m4trix/trace-viewer exec m4trix-trace-viewer --adapter fs --path ./tmp/tracing-example --port 4319
```

- **`--adapter fs`** — read traces via `FsStructureStoreAdapter` / `FsPayloadStoreAdapter` at `--path`.
- **`--adapter aws-stack`** — DynamoDB structure + S3 payloads via `TRACE_DYNAMO_TABLE`, `TRACE_S3_BUCKET`, and `AWS_REGION`.
- **`--port`** — HTTP listen port (default `4319`).
- **`--path`** — trace root for `fs` (default `tmp/tracing-example`).
- **`--no-mcp`** — do not serve the MCP endpoint at `/mcp` (see below).

Then open **http://127.0.0.1:4319** in a browser.

The viewer has no login. It listens on this computer only and answers only requests for `localhost`,
`127.0.0.1` or `[::1]`, so a web page cannot read your traces through your browser. To open it under
another name, start it in code: `startTraceViewerServer({ …, host: '0.0.0.0', allowedHostnames: ['devbox.local'] })`.
Then everybody who reaches it can read all traces.

## MCP server for coding agents

The running viewer also serves an [MCP](https://modelcontextprotocol.io) endpoint at
**http://127.0.0.1:4319/mcp** (Streamable HTTP). Coding agents connect to it over localhost to
inspect, search and compare the same traces you see in the UI. Agents need no trace path or
credentials, and payloads loaded by one call stay searchable for later calls.

```bash
# Claude Code
claude mcp add --transport http m4trix-traces http://127.0.0.1:4319/mcp
```

Other clients take the same URL, e.g. `.mcp.json` / Cursor:
`{ "mcpServers": { "m4trix-traces": { "type": "http", "url": "http://127.0.0.1:4319/mcp" } } }`.
Clients without HTTP support can bridge with `npx -y mcp-remote http://127.0.0.1:4319/mcp`.

Like the page, the endpoint only answers requests for a name of this computer. Disable it with
`--no-mcp`. To run the MCP without the
viewer, `m4trix-trace-viewer mcp --path <dir>` serves it over stdio instead.

| Tool | Purpose |
| --- | --- |
| `list_traces` | Newest-first traces filtered by status, project, session, user, name, `tags`, `labels` (including `null` for unlabeled), `truncated`, `keep`, metadata, time range, latency |
| `get_trace` | Run tree outline (LangGraph plumbing hidden by default, errors never hidden) |
| `find_runs` | Runs by type, name / `runName`, `agent`, status, error text, latency, tokens, `tags`, `excludeTags`, `labels`, `truncated`, metadata across traces |
| `get_run` | One run: ancestry, timing, full error, children, payload previews |
| `get_payload` | Payload as outline or JSON, narrowed by JSONPath, paged with `offset` |
| `load_trace_payloads` | Load trace payloads into the in-memory search index |
| `search_payloads` | Text/regex search; identical values grouped at the run where they first appeared |
| `analyze_trace` | Root-cause errors, unfinished/orphan runs, critical path, token hotspots, duplicate tool runs sharing `toolCallId`, loops, swallowed errors |
| `get_conversation` | Chat transcript (OpenAI, Anthropic, LangChain shapes) of a run |
| `compare` | Diff two runs' payloads, or align two traces run by run |
| `annotate` | Write a trace/run annotation (the tool tells agents to ask the user first) |
| `label_record` | Set or clear a structured label on a trace or run (validated against project tag groups and built-in `pii`; logs audit history). Approving `pii` (`freeOfPII` / `redacted`) is disabled by default unless `allowPiiApproval: true` is enabled on the MCP server |
| `add_correction` | Store a human-corrected assistant output on a model run (resets `pii` to `unreviewed` and logs audit history) |
| `get_model_call` | Extract a provider-neutral `ModelCall` for an `llm` / `chat_model` run (merged chunks, `systemPromptHash`, joined tool results, labels, correction) |
| `export_dataset` | Guarded JSONL dataset export (`neutral-jsonl`, `openai-sft-jsonl`, `anthropic-sft-jsonl`, `bedrock-sft-jsonl`, `preference-jsonl`) with optional `agent` and `runName` call-level filters and a SHA-256 manifest (`byAgent` included); refuses unapproved PII and truncated runs. Pass `outputPath` to write large datasets (`<outputPath>` + `<outputPath>.manifest.json`) to disk instead of returning inline |
| `get_tag_groups` | Read a project's structured tag group definitions (always includes built-in `pii`) |
| `put_tag_groups` | Save custom tag group definitions for a project (keeps built-in `pii` intact and bumps config version) |
| `set_trace_keep` | Pin or unpin a trace to exempt it from retention / DynamoDB TTL and S3 lifecycle rules (`m4trix-keep=true` vs default `m4trix-keep=false`) |

Trace ids accept `latest` or a unique prefix; run ids accept a unique prefix. Payload strings that
contain JSON are decoded, so paths and search reach into serialized tool arguments.

**MCP safety defaults:**

- **`allowPiiApproval` defaults to `false`**: `label_record` blocks agents from setting `pii` to
  `freeOfPII` or `redacted` over MCP so PII approval remains a human-reviewed step (agents can still
  set `containsPII`, `unreviewed`, and custom tag groups). Pass `allowPiiApproval: true` to
  `startTraceViewerServer`, `createTraceMcpServer`, `createTraceMcpHttpHandler`, or `TraceTools`
  only when you explicitly want to opt in.
- **Large exports use `outputPath`**: Inline `export_dataset` responses that exceed `50,000`
  characters fail with a `TraceToolError` instead of being silently truncated mid-line. Pass
  `outputPath` to write the JSONL and `<outputPath>.manifest.json` directly to disk and return a
  compact summary.

## Workbench Layout & Fine-Tuning Curation UI

The browser UI is organized as a full-height workbench with a thin left icon **navigation rail**:

- **Full-screen workspaces:** switch cleanly between **Traces** (trace list, run tree / waterfall,
  and run detail inspector), **Review** (dedicated sequential review queue with an unreviewed count
  badge on the rail), and **Dataset** (dataset readiness overview, tag group management, and guarded
  JSONL export).
- **Theme toggle & Settings:** toggle dark and light themes directly from the bottom of the
  navigation rail, or choose **Dark**, **Light**, or **System** theme preference (alongside custom
  payload profiles and auto-refresh controls) in **Settings**.

Beyond trace debugging, the workbench supports curating production traces into fine-tuning datasets:

- **Agent badge in Run Detail:** displays the owning agent (`run.agent.name`) in the Run Detail
  panel so multi-agent model and tool spans are immediately attributable.
- **Label bar, keyboard shortcuts & audit history:** view and set structured labels per tag group
  on the selected trace or run, use single-key shortcuts for rapid triage, and inspect the
  expandable audit history (`annotation.history`) showing every label, score, correction, and keep
  change with timestamp and author.
- **Sidebar range & keyboard selection + sticky bulk bar:** multi-select traces directly in the
  sidebar and apply bulk mutations without losing your selection:
  - `Shift+Click`: inclusive range select or deselect from the anchor row; repeated `Shift+Click`
    resizes the active range from the same anchor while keeping selections outside the range.
  - `Cmd/Ctrl+Click`: toggle an individual trace in or out of the selection.
  - `Shift+↑` / `Shift+↓`: extend or adjust the selected range via keyboard.
  - `Cmd/Ctrl+A`: select all currently loaded/visible rows (always scoped to **loaded rows only**,
    never affecting unloaded pages).
  - `Esc`: clear the current selection.
  - **Persistent selection across bulk actions:** completing a bulk action keeps the selected traces
    active so you can chain multiple mutations (e.g. label `pii=freeOfPII`, label `split=train`, and
    pin with Keep) without re-selecting.
  - **Sticky bulk action bar:** stays anchored while scrolling with **Label** (`traces.bulkLabel`),
    **Clear label** (`traces.bulkLabel` with `value: null`), and **Keep / Unpin**
    (`traces.bulkSetKeep`).
- **Saved views:** save, switch, and manage named filter presets combining status, project, tags,
  structured labels (including unlabeled `null` filters), truncated state, and pinned (`keep`)
  state.
- **Review workspace ("next unreviewed"):** step sequentially through the current review queue (for
  example `pii=unreviewed`), applying labels or corrections and advancing straight to the next
  unreviewed trace.
- **Correction editor & diff:** edit any `llm` / `chat_model` run's assistant text or tool calls to
  save a human correction, review the diff against the original model output, and re-verify `pii`
  status (which automatically resets to `unreviewed` on every correction).
- **Media blob rendering:** renders extracted `kind: "media"` payload blobs (inline image previews
  and PDF viewers) directly inside run payloads.
- **Truncated badges:** surfaces visual badges on traces with `hasTruncatedPayloads` and runs with
  `truncated` payloads so reviewers can immediately spot incomplete captures blocked from export.
- **Keep pin toggle:** pin or unpin a trace from the header (or in bulk from the sidebar sticky bar)
  to exempt it from DynamoDB TTL and flip the S3 lifecycle tag from the default `m4trix-keep=false`
  to `m4trix-keep=true` across its payloads and blobs (preserving existing user tags).
- **Dataset workspace (Dataset Readiness, Tag Groups editor & Guarded JSONL export):** view dataset
  readiness counts (total, export-eligible, truncated, corrected, duplicate input groups, token
  totals, label distributions, and per-agent `byAgent` breakdown), filter overview and exports by
  `agent`, manage per-project custom tag groups alongside the locked built-in `pii` group, and run
  guarded exports (`neutral-jsonl`, `openai-sft-jsonl`, `anthropic-sft-jsonl`, `bedrock-sft-jsonl`,
  `preference-jsonl`) complete with a SHA-256 provenance manifest.

## Trace profiles and the AI payload mapper

Profiles control how the run detail panel renders payloads. **Raw** and **LangGraph** are built in;
**custom profiles** (✦) are JSON mappings stored in the browser's localStorage. Each custom profile
can be enabled, selected, edited, exported/imported, duplicated and restored from its version
history (Settings → Custom profiles).

A mapping is a list of rules (first match wins) that turn payloads into messages, tool calls, tool
results, key/value lists, markdown, code and tables, plus optional metadata keys and `usage` rules
that feed the trace-wide token/cost aggregates.

**✦ New AI profile** samples input/output payloads from the current trace or the last N traces
(grouped by run type, name and side), lets you review exactly what will be sent (with optional
redaction), and asks a model to write the mapping. The result is validated, dry-run against the
full payloads and repaired automatically before you preview it side by side and save it.
**✦ Improve** re-samples (prioritising unmatched or broken payload groups, or a run you pick via
"Improve with this run"), checks stored samples for regressions, and saves the result as a new
version with a rule diff and before/after coverage.

Bring your own key — requests go directly from the browser to the provider; the trace-viewer
server never sees the key. Keys stay in memory unless "Remember keys on this device" is enabled.

| Provider | Endpoint | Auth |
| --- | --- | --- |
| Claude API | `api.anthropic.com` (Messages API via `@anthropic-ai/sdk`) | Anthropic API key |
| OpenAI | `api.openai.com/v1/responses` (JSON mode) | OpenAI API key |
| Amazon Bedrock | `bedrock-runtime.<region>.amazonaws.com` (Converse API, any text model) | Bedrock API key or access keys (SigV4) |
| Amazon Bedrock Mantle | `bedrock-mantle.<region>.api.aws` (Claude Messages API, `anthropic.*` model ids) | Bedrock API key or access keys (SigV4) |

## Programmatic usage

```ts
import { createFsTraceViewerApi, startTraceViewerServer } from '@m4trix/trace-viewer';

const traceViewerApi = createFsTraceViewerApi('./tmp/tracing-example');
startTraceViewerServer({ traceViewerApi, port: 4319 });
```

`startTraceViewerServer` serves the MCP at `/mcp` unless `mcp: false` is passed.
`createTraceMcpHttpHandler({ traceViewerApi })` returns a Node request handler to mount it elsewhere,
and `createTraceMcpServer({ traceViewerApi })` returns an `McpServer` for any MCP transport
(`startTraceMcpStdioServer` does that for stdio).

## tRPC procedures

- `projects.getTagGroups` — `TraceViewerApi.getProjectTagGroups`
- `projects.putTagGroups` — `TraceViewerApi.putProjectTagGroups`
- `traces.list` — `TraceViewerApi.listTraces` (supports `status`, `projectId`, `labels`, `hasTruncatedPayloads`, `keep`, `limit`, `cursor`)
- `traces.getTree` — `TraceViewerApi.getTraceTree`
- `traces.getPayload` — `TraceViewerApi.getPayload` (lazy load in the UI, optional `inlineMedia`)
- `traces.patchAnnotation` — `TraceViewerApi.patchTraceAnnotation`
- `traces.patchRunAnnotation` — `TraceViewerApi.patchRunAnnotation`
- `traces.label` — `TraceViewerApi.label`
- `traces.bulkLabel` — `TraceViewerApi.bulkLabel`
- `traces.setKeep` — `TraceViewerApi.setTraceKeep`
- `traces.bulkSetKeep` — `TraceViewerApi.bulkSetTraceKeep` (pins or unpins up to 500 traces)
- `traces.addCorrection` — `TraceViewerApi.addCorrection`
- `traces.getModelCall` — `TraceViewerApi.getModelCall`
- `traces.getModelCallsForTrace` — `TraceViewerApi.getModelCallsForTrace`
- `traces.datasetOverview` — collects `ModelCall`s (with optional `agent` filter) and runs `computeDatasetOverview`
- `traces.exportDataset` — collects `ModelCall`s (with optional `agent` filter) and runs guarded `exportDataset`

## Develop

The package build is intentionally split but still portable:

- `tsup` builds the publishable Node library and CLI into `dist/`.
- `vite build` builds the browser app from `src/app/index.html` into `dist/client/`.
- `pnpm run build` is just `tsup && vite build`, using package-local binaries resolved by the package manager.

```bash
pnpm --filter @m4trix/trace-viewer build
pnpm --filter @m4trix/trace-viewer test
```
