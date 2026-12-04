import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TraceViewerApi } from '@m4trix/tracing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFixtureTraceApi, FAILING_TRACE_ID, PASSING_TRACE_ID } from './test-fixtures';
import { statusIcon, TraceToolError } from './trace-access';
import { TraceTools } from './trace-tools';

let api: TraceViewerApi;
let dir: string;
let tools: TraceTools;

beforeEach(async () => {
  ({ api, dir } = await createFixtureTraceApi());
  tools = new TraceTools(api);
});

describe('listTraces', () => {
  it('lists newest first and filters by status and metadata', async () => {
    const all = await tools.listTraces({});
    expect(all.indexOf(PASSING_TRACE_ID)).toBeLessThan(all.indexOf(FAILING_TRACE_ID));

    const failing = await tools.listTraces({ status: 'error', metadata: { env: 'dev' } });
    expect(failing).toContain(FAILING_TRACE_ID);
    expect(failing).not.toContain(PASSING_TRACE_ID);
  });

  it('paginates with offset', async () => {
    const first = await tools.listTraces({ limit: 1 });
    expect(first).toContain(PASSING_TRACE_ID);
    expect(first).toContain('offset=1');
    const second = await tools.listTraces({ limit: 1, offset: 1 });
    expect(second).toContain(FAILING_TRACE_ID);
    expect(await tools.listTraces({ name: 'nope' })).toBe('No traces match.');
  });

  it('filters by session and user, and shows them per trace', async () => {
    const thread = await tools.listTraces({ sessionId: 'thread-1' });
    expect(thread).toContain(FAILING_TRACE_ID);
    expect(thread).not.toContain(PASSING_TRACE_ID);
    expect(thread).toContain('session=thread-1');
    expect(thread).toContain('user=user-1');

    expect(await tools.listTraces({ userId: 'user-1', sessionId: 'thread-2' })).toBe(
      'No traces match.',
    );
  });

  it('rejects invalid name regexes', async () => {
    await expect(tools.listTraces({ name: '(' })).rejects.toThrow(TraceToolError);
  });
});

describe('getTrace', () => {
  it('resolves latest and id prefixes and hides LangGraph noise by default', async () => {
    const latest = await tools.getTrace({ traceId: 'latest' });
    expect(latest).toContain(PASSING_TRACE_ID);

    const tree = await tools.getTrace({ traceId: 'aaaa1111' });
    expect(tree).toContain('✗ tool lookup_order');
    expect(tree).toContain('Order service timeout');
    expect(tree.split('\n\n')[1]).not.toContain('ChannelWrite');
    expect(tree).toContain('1 run hidden');

    expect(await tools.getTrace({ traceId: 'aaaa1111', hide: '' })).toContain('ChannelWrite<...>');
  });

  it('focuses a subtree and limits depth', async () => {
    const focused = await tools.getTrace({ traceId: FAILING_TRACE_ID, focusRunId: 'a-tool' });
    expect(focused).toContain('focus: support-agent › lookup_order');
    expect(focused).not.toContain('cache_get');

    const shallow = await tools.getTrace({ traceId: FAILING_TRACE_ID, maxDepth: 0 });
    expect(shallow).toContain('runs below max depth');
  });

  it('fails for unknown traces and ambiguous run prefixes', async () => {
    await expect(tools.getTrace({ traceId: 'zzzz' })).rejects.toThrow('Trace "zzzz" not found.');
    await expect(
      tools.getTrace({ traceId: FAILING_TRACE_ID, focusRunId: 'a-cache' }),
    ).rejects.toThrow('ambiguous');
  });
});

describe('findRuns', () => {
  it('finds error runs across traces', async () => {
    const result = await tools.findRuns({ status: 'error', type: ['tool'] });
    expect(result).toContain('1 matching run in 2 searched traces');
    expect(result).toContain('lookup_order');
  });

  it('filters by error text, name and latency', async () => {
    expect(await tools.findRuns({ errorContains: 'TIMEOUT' })).toContain('[a-tool]');
    expect(await tools.findRuns({ name: '^cache', limit: 1 })).toContain('2 more matches');
    expect(await tools.findRuns({ minLatencyMs: 100_000 })).toBe('No runs match in 2 traces.');
  });
});

describe('getRun', () => {
  it('shows ancestry, full error and decoded payload previews', async () => {
    const result = await tools.getRun({ traceId: FAILING_TRACE_ID, runId: 'a-tool' });
    expect(result).toContain('path: support-agent › lookup_order');
    expect(result).toContain('error: TimeoutError: Order service timeout after 3000ms');
    expect(result).toContain('input: {"orderId":42}');
    expect(result).toContain('output: (none)');
  });
});

describe('getPayload', () => {
  it('reads a path inside a payload', async () => {
    const result = await tools.getPayload({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      side: 'input',
      path: '$.messages[-1].content',
    });
    expect(result).toBe(
      'input of chat_model ChatOpenAI [a-llm] at $.messages[1].content\nWhere is my order 42?',
    );
  });

  it('falls back to an outline when too large and pages in json mode', async () => {
    const outline = await tools.getPayload({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      side: 'input',
      maxChars: 20,
    });
    expect(outline).toContain('too large for one response');
    expect(outline).toContain('$.messages  array[2]');

    const page = await tools.getPayload({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      side: 'input',
      mode: 'json',
      maxChars: 20,
    });
    expect(page).toContain('continue with offset=20');
  });

  it('lists multiple matches and explains missing ones', async () => {
    const many = await tools.getPayload({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      side: 'input',
      path: '$.messages[*].role',
    });
    expect(many).toContain('2 matches');
    expect(many).toContain('$.messages[0].role: "system"');

    const none = await tools.getPayload({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      side: 'input',
      path: '$.nope',
    });
    expect(none).toContain('matched nothing');
  });

  it('fails when the run has no payload on that side', async () => {
    await expect(
      tools.getPayload({ traceId: FAILING_TRACE_ID, runId: 'a-notify' }),
    ).rejects.toThrow('has no output payload yet (still running)');
    await expect(tools.getPayload({ traceId: FAILING_TRACE_ID })).rejects.toThrow(
      'Pass either ref',
    );
  });
});

describe('loadTracePayloads + searchPayloads', () => {
  it('requires loading before searching everything', async () => {
    expect(await tools.searchPayloads({ query: 'order' })).toContain('No payloads loaded yet');
  });

  it('loads traces and groups identical values at their first occurrence', async () => {
    const loaded = await tools.loadTracePayloads({ traceIds: [FAILING_TRACE_ID] });
    expect(loaded).toContain('11 loaded');

    const result = await tools.searchPayloads({ query: 'cache miss' });
    expect(result).toContain('1 distinct matching value (3 occurrences)');
    expect(result).toContain('first: trace aaaa1111 · tool cache_get [a-cache-1] · output $.error');
    expect(result).toContain('in support-agent');

    const reloaded = await tools.loadTracePayloads({ traceIds: [FAILING_TRACE_ID] });
    expect(reloaded).toContain('0 loaded, 11 cached');
  });

  it('auto-loads traceIds and searches inside decoded JSON strings', async () => {
    const result = await tools.searchPayloads({
      query: '^42$',
      regex: true,
      traceIds: [PASSING_TRACE_ID],
      side: 'input',
    });
    expect(result).toContain('tool lookup_order [b-tool] · input $.orderId');
    expect(result).not.toContain('aaaa1111');
  });

  it('applies run filters and rejects invalid regexes', async () => {
    await tools.loadTracePayloads({});
    const result = await tools.searchPayloads({ query: 'order 42', runType: ['chain'] });
    expect(result).toContain('chain support-agent');
    expect(result).not.toContain('ChatOpenAI');
    await expect(tools.searchPayloads({ query: '(', regex: true })).rejects.toThrow(
      'Invalid query regex',
    );
  });

  it('reports payloads that failed to load', async () => {
    const getPayload = vi.spyOn(api, 'getPayload').mockRejectedValueOnce(new Error('denied'));
    const loaded = await tools.loadTracePayloads({ traceIds: [PASSING_TRACE_ID] });
    expect(getPayload).toHaveBeenCalled();
    expect(loaded).toContain('1 failed (denied)');
    expect(await tools.searchPayloads({ query: 'zzz' })).toContain('1 payload failed to load');
  });
});

describe('analyzeTrace', () => {
  it('reports root causes, unfinished runs, loops and swallowed errors', async () => {
    const report = await tools.analyzeTrace({ traceId: FAILING_TRACE_ID });
    expect(report).toContain('## Errors (2 error runs, 1 root cause)');
    expect(report).toContain('path: support-agent › lookup_order');
    expect(report).toContain('## Unfinished runs (1; trace finished');
    expect(report).toContain('3× tool cache_get');
    expect(report).toContain('cache miss for order:42');
    expect(report).toContain('critical path: support-agent (5.00s) › lookup_order (3.00s)');
  });

  it('skips payload checks when payloads are not loaded', async () => {
    const report = await tools.analyzeTrace({ traceId: FAILING_TRACE_ID, loadPayloads: false });
    expect(report).toContain('payloads NOT loaded');
    expect(report).not.toContain('Error-like values');
  });
});

describe('getConversation', () => {
  it('renders chat input and tool calls from the output', async () => {
    const result = await tools.getConversation({ traceId: FAILING_TRACE_ID, runId: 'a-llm' });
    expect(result).toContain('[input $.messages] 2 messages');
    expect(result).toContain('#1 user: Where is my order 42?');
    expect(result).toContain('↳ tool_call lookup_order id=call_1 {"orderId":42}');
  });

  it('keeps the last messages when capped and explains when none exist', async () => {
    const capped = await tools.getConversation({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      side: 'input',
      maxMessages: 1,
    });
    expect(capped).toContain('(first 1 omitted)');
    expect(capped).toContain('#1 user');
    expect(capped).not.toContain('#0 system');

    expect(await tools.getConversation({ traceId: FAILING_TRACE_ID, runId: 'a-tool' })).toContain(
      'No chat messages recognized',
    );
  });
});

describe('compare', () => {
  it('diffs two runs field by field and payload by payload', async () => {
    const result = await tools.compare({
      a: { traceId: FAILING_TRACE_ID, runId: 'a-tool' },
      b: { traceId: PASSING_TRACE_ID, runId: 'b-tool' },
    });
    expect(result).toContain('~ status: "error" → "success"');
    expect(result).toContain('input: identical');
    expect(result).toContain('~ $: undefined → {"orderId":42,"status":"shipped"}');
  });

  it('aligns trace structure', async () => {
    const result = await tools.compare({
      a: { traceId: FAILING_TRACE_ID },
      b: { traceId: PASSING_TRACE_ID },
    });
    expect(result).toContain('- tool lookup_order #1: error → success [a-tool ↔ b-tool]');
    expect(result).toContain('runs only in A (5)');
    expect(result).toContain('latency changes');
  });

  it('requires runId on both sides or neither', async () => {
    await expect(
      tools.compare({
        a: { traceId: FAILING_TRACE_ID, runId: 'a-tool' },
        b: { traceId: PASSING_TRACE_ID },
      }),
    ).rejects.toThrow('Pass runId for both sides');
  });
});

describe('annotate', () => {
  it('merges annotations onto traces and runs in the store', async () => {
    await tools.annotate({
      traceId: FAILING_TRACE_ID,
      annotation: { agent_notes: 'timeout upstream' },
    });
    const trace = JSON.parse(
      await readFile(join(dir, 'traces', FAILING_TRACE_ID, 'trace.json'), 'utf-8'),
    );
    expect(trace.annotation).toEqual({ agent_notes: 'timeout upstream' });

    const result = await tools.annotate({
      traceId: FAILING_TRACE_ID,
      runId: 'a-tool',
      annotation: { cause: 'timeout' },
    });
    expect(result).toBe('Annotated run a-tool (lookup_order): {"cause":"timeout"}');
  });

  it('fails for unknown runs', async () => {
    await expect(
      tools.annotate({ traceId: FAILING_TRACE_ID, runId: 'missing', annotation: {} }),
    ).rejects.toThrow('Run "missing" not found');
  });
});

describe('statusIcon', () => {
  it('marks cancelled runs apart from successes, errors and running ones', () => {
    expect(['success', 'error', 'cancelled', 'running'].map(statusIcon)).toEqual([
      '✓',
      '✗',
      '⊘',
      '…',
    ]);
  });
});

describe('schema version compatibility', () => {
  it('notes skipped newer traces in listTraces and reports an error on getTrace', async () => {
    const futureDir = join(dir, 'traces', 'future-v2');
    await mkdir(futureDir, { recursive: true });
    await writeFile(
      join(futureDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 2,
        traceId: 'future-v2',
        rootRunId: 'future-root',
        name: 'FutureTrace',
        status: 'success',
        startTime: '2026-09-01T00:00:00.000Z',
        runCount: 1,
      }),
    );

    const listed = await tools.listTraces({});
    expect(listed).toContain('Note: skipped 1 trace written with a newer schemaVersion');

    await expect(tools.getTrace({ traceId: 'future-v2' })).rejects.toThrow(
      /schemaVersion 2.*max supported: 1/,
    );
  });
});

describe('analyzeTrace duplicate tool runs', () => {
  it('flags overlapping/nested tool runs sharing toolCallId but ignores sequential retries', async () => {
    const traceId = 'dup-tool-trace';
    const traceDir = join(dir, 'traces', traceId);
    await mkdir(traceDir, { recursive: true });
    await writeFile(
      join(traceDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 1,
        traceId,
        rootRunId: 'root',
        name: 'WrapperAgent',
        status: 'success',
        startTime: '2026-08-01T00:00:00.000Z',
        endTime: '2026-08-01T00:00:05.000Z',
        latencyMs: 5000,
        runCount: 5,
      }),
    );
    const runs = [
      {
        schemaVersion: 1,
        traceId,
        runId: 'root',
        type: 'agent',
        name: 'WrapperAgent',
        status: 'success',
        startTime: '2026-08-01T00:00:00.000Z',
        endTime: '2026-08-01T00:00:05.000Z',
        latencyMs: 5000,
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'wrap-outer',
        parentRunId: 'root',
        type: 'tool',
        name: 'search_docs',
        status: 'success',
        startTime: '2026-08-01T00:00:00.100Z',
        endTime: '2026-08-01T00:00:01.000Z',
        latencyMs: 900,
        extra: { toolCallId: 'call_dup' },
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'wrap-inner',
        parentRunId: 'root',
        type: 'tool',
        name: 'search_docs',
        status: 'success',
        startTime: '2026-08-01T00:00:00.120Z',
        endTime: '2026-08-01T00:00:00.950Z',
        latencyMs: 830,
        extra: { toolCallId: 'call_dup' },
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'retry-1',
        parentRunId: 'root',
        type: 'tool',
        name: 'fetch_url',
        status: 'error',
        startTime: '2026-08-01T00:00:02.000Z',
        endTime: '2026-08-01T00:00:02.500Z',
        latencyMs: 500,
        extra: { toolCallId: 'call_retry' },
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'retry-2',
        parentRunId: 'root',
        type: 'tool',
        name: 'fetch_url',
        status: 'success',
        startTime: '2026-08-01T00:00:03.000Z',
        endTime: '2026-08-01T00:00:03.500Z',
        latencyMs: 500,
        extra: { toolCallId: 'call_retry' },
      },
    ];
    await writeFile(
      join(traceDir, 'runs.ndjson'),
      `${runs.map((run) => JSON.stringify(run)).join('\n')}\n`,
    );

    const report = await tools.analyzeTrace({ traceId });
    expect(report).toContain('## Duplicate tool runs (shared toolCallId; likely wrapper layers)');
    expect(report).toContain('2× tool search_docs [toolCallId=call_dup] (siblings)');
    expect(report).not.toContain('call_retry');
  });
});

describe('tag filtering', () => {
  it('filters runs by tags and excludeTags in findRuns and lists traces by tags', async () => {
    const traceId = 'tagged-trace';
    const traceDir = join(dir, 'traces', traceId);
    await mkdir(traceDir, { recursive: true });
    await writeFile(
      join(traceDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 1,
        traceId,
        rootRunId: 'root',
        name: 'TaggedAgent',
        status: 'success',
        startTime: '2026-08-02T00:00:00.000Z',
        endTime: '2026-08-02T00:00:01.000Z',
        latencyMs: 1000,
        runCount: 3,
        tags: ['prod', 'checkout'],
      }),
    );
    const runs = [
      {
        schemaVersion: 1,
        traceId,
        runId: 'root',
        type: 'agent',
        name: 'TaggedAgent',
        status: 'success',
        startTime: '2026-08-02T00:00:00.000Z',
        tags: ['prod', 'checkout'],
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'main-llm',
        parentRunId: 'root',
        type: 'chat_model',
        name: 'main',
        status: 'success',
        startTime: '2026-08-02T00:00:00.100Z',
        tags: ['model:main'],
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'hidden-llm',
        parentRunId: 'root',
        type: 'chat_model',
        name: 'classifier',
        status: 'success',
        startTime: '2026-08-02T00:00:00.200Z',
        tags: ['langsmith:hidden', 'nostream', 'model:fast'],
      },
    ];
    await writeFile(
      join(traceDir, 'runs.ndjson'),
      `${runs.map((run) => JSON.stringify(run)).join('\n')}\n`,
    );

    const listed = await tools.listTraces({ tags: ['checkout'] });
    expect(listed).toContain(traceId);
    expect(listed).not.toContain(PASSING_TRACE_ID);

    const hiddenOnly = await tools.findRuns({
      traceIds: [traceId],
      tags: ['langsmith:hidden', 'nostream'],
    });
    expect(hiddenOnly).toContain('classifier');
    expect(hiddenOnly).not.toContain('main-llm');

    const visibleModels = await tools.findRuns({
      traceIds: [traceId],
      type: ['chat_model'],
      excludeTags: ['langsmith:hidden'],
    });
    expect(visibleModels).toContain('main');
    expect(visibleModels).not.toContain('classifier');

    const runDetails = await tools.getRun({ traceId, runId: 'hidden-llm' });
    expect(runDetails).toContain('tags: langsmith:hidden, nostream, model:fast');
  });
});

describe('curation labels, truncated flags, and keep indicators', () => {
  it('filters traces and runs by labels and truncated flags, and renders [truncated] / [keep]', async () => {
    const truncatedTraceId = 'trunc-trace-1';
    const traceDir = join(dir, 'traces', truncatedTraceId);
    await mkdir(traceDir, { recursive: true });
    await writeFile(
      join(traceDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 1,
        traceId: truncatedTraceId,
        rootRunId: 't-root',
        name: 'TruncatedAgent',
        status: 'success',
        startTime: '2026-08-03T00:00:00.000Z',
        endTime: '2026-08-03T00:00:01.000Z',
        latencyMs: 1000,
        runCount: 2,
        hasTruncatedPayloads: true,
        keep: true,
      }),
    );
    await writeFile(
      join(traceDir, 'runs.ndjson'),
      `${[
        {
          schemaVersion: 1,
          traceId: truncatedTraceId,
          runId: 't-root',
          type: 'agent',
          name: 'TruncatedAgent',
          status: 'success',
          startTime: '2026-08-03T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: truncatedTraceId,
          runId: 't-llm',
          parentRunId: 't-root',
          type: 'chat_model',
          name: 'BigModel',
          status: 'success',
          startTime: '2026-08-03T00:00:00.100Z',
          truncated: { input: true },
        },
      ]
        .map((run) => JSON.stringify(run))
        .join('\n')}\n`,
    );

    const truncatedOnly = await tools.listTraces({ truncated: true });
    expect(truncatedOnly).toContain(truncatedTraceId);
    expect(truncatedOnly).toContain('[truncated]');
    expect(truncatedOnly).toContain('[keep]');
    expect(truncatedOnly).not.toContain(PASSING_TRACE_ID);

    const nonTruncated = await tools.listTraces({ truncated: false });
    expect(nonTruncated).toContain(PASSING_TRACE_ID);
    expect(nonTruncated).not.toContain(truncatedTraceId);

    const truncatedRuns = await tools.findRuns({
      traceIds: [truncatedTraceId],
      truncated: true,
    });
    expect(truncatedRuns).toContain('BigModel');
    expect(truncatedRuns).toContain('[truncated]');
    expect(truncatedRuns).not.toContain('TruncatedAgent  ');

    const nonTruncatedRuns = await tools.findRuns({
      traceIds: [truncatedTraceId],
      truncated: false,
    });
    expect(nonTruncatedRuns).toContain('TruncatedAgent');
    expect(nonTruncatedRuns).not.toContain('BigModel');

    const runDetails = await tools.getRun({ traceId: truncatedTraceId, runId: 't-llm' });
    expect(runDetails).toContain('truncated: input');
  });

  it('blocks PII self-approval by default while allowing containsPII, unreviewed, and custom tags', async () => {
    await expect(
      tools.labelRecord({
        traceId: PASSING_TRACE_ID,
        group: 'pii',
        value: 'freeOfPII',
        author: 'agent',
      }),
    ).rejects.toThrow(/allowPiiApproval/);

    await expect(
      tools.labelRecord({
        traceId: PASSING_TRACE_ID,
        runId: 'b-llm',
        group: 'pii',
        value: 'redacted',
        author: 'agent',
      }),
    ).rejects.toThrow(TraceToolError);

    await expect(
      tools.labelRecord({
        traceId: PASSING_TRACE_ID,
        group: 'pii',
        value: ['freeOfPII'],
        author: 'agent',
      }),
    ).rejects.toThrow(TraceToolError);

    // Non-approval PII labels and custom tag groups remain allowed by default
    const flagged = await tools.labelRecord({
      traceId: PASSING_TRACE_ID,
      group: 'pii',
      value: 'containsPII',
      author: 'agent',
    });
    expect(flagged).toContain('pii=containsPII');

    const reset = await tools.labelRecord({
      traceId: PASSING_TRACE_ID,
      group: 'pii',
      value: 'unreviewed',
      author: 'agent',
    });
    expect(reset).toContain('pii=unreviewed');

    const custom = await tools.labelRecord({
      traceId: PASSING_TRACE_ID,
      group: 'quality',
      value: 'good',
      author: 'agent',
    });
    expect(custom).toContain('quality=good');
  });

  it('supports labelRecord, effective run label inheritance, and getRun curation details', async () => {
    const adminTools = new TraceTools(api, { allowPiiApproval: true });

    const traceRes = await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });
    expect(traceRes).toContain('pii=freeOfPII');

    await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      group: 'quality',
      value: 'good',
      author: 'alice',
    });

    const approved = await adminTools.listTraces({ labels: { pii: 'freeOfPII', quality: 'good' } });
    expect(approved).toContain(PASSING_TRACE_ID);
    expect(approved).not.toContain(FAILING_TRACE_ID);

    // Default effective pii is 'unreviewed'; null matches missing explicit label.
    const unreviewed = await adminTools.listTraces({ labels: { pii: 'unreviewed' } });
    expect(unreviewed).toContain(FAILING_TRACE_ID);
    expect(unreviewed).not.toContain(PASSING_TRACE_ID);

    const missingExplicitQuality = await adminTools.listTraces({ labels: { quality: null } });
    expect(missingExplicitQuality).toContain(FAILING_TRACE_ID);
    expect(missingExplicitQuality).not.toContain(PASSING_TRACE_ID);

    // Runs inherit trace labels (so b-tool inherits pii=freeOfPII and quality=good from PASSING_TRACE_ID)
    const inheritedRuns = await adminTools.findRuns({
      traceIds: [PASSING_TRACE_ID],
      labels: { pii: 'freeOfPII', quality: 'good' },
    });
    expect(inheritedRuns).toContain('[b-llm]');
    expect(inheritedRuns).toContain('[b-tool]');

    // Strictest PII wins: trace containsPII overrides run freeOfPII
    await adminTools.labelRecord({
      traceId: FAILING_TRACE_ID,
      group: 'pii',
      value: 'containsPII',
      author: 'alice',
    });
    await adminTools.labelRecord({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });
    await adminTools.labelRecord({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      group: 'quality',
      value: 'good',
      author: 'alice',
    });

    expect(
      await adminTools.findRuns({
        traceIds: [FAILING_TRACE_ID],
        labels: { pii: 'freeOfPII' },
      }),
    ).toBe('No runs match in 1 trace.');

    const strictestRuns = await adminTools.findRuns({
      traceIds: [FAILING_TRACE_ID],
      labels: { pii: 'containsPII', quality: 'good' },
    });
    expect(strictestRuns).toContain('[a-llm]');
    expect(strictestRuns).not.toContain('[a-tool]');

    const unlabeledQualityRuns = await adminTools.findRuns({
      traceIds: [FAILING_TRACE_ID],
      labels: { quality: null },
    });
    expect(unlabeledQualityRuns).toContain('[a-tool]');
    expect(unlabeledQualityRuns).not.toContain('[a-llm]');

    const failingRunDetails = await adminTools.getRun({
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
    });
    expect(failingRunDetails).toContain('labels: pii=containsPII');
    expect(failingRunDetails).toContain('quality=good');

    // Validation error wrapped as TraceToolError
    await expect(
      adminTools.labelRecord({
        traceId: PASSING_TRACE_ID,
        group: 'pii',
        value: 'invalid_value',
      }),
    ).rejects.toThrow(TraceToolError);

    // Clearing a run label with null
    await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });
    await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'quality',
      value: 'bad',
      author: 'alice',
    });
    const cleared = await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'quality',
      value: null,
      author: 'alice',
    });
    expect(cleared).toContain('pii=freeOfPII');
    expect(cleared).not.toContain('quality=');

    const details = await adminTools.getRun({ traceId: PASSING_TRACE_ID, runId: 'b-llm' });
    expect(details).toContain('labels: pii=freeOfPII');
    expect(details).toContain('history: 3 entries');
  });

  it('saves corrections via addCorrection, resets pii to unreviewed, and surfaces them in getRun', async () => {
    const adminTools = new TraceTools(api, { allowPiiApproval: true });
    await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });

    const saved = await adminTools.addCorrection({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      text: 'Your order 42 has shipped and arrives tomorrow.',
      stopReason: 'end_turn',
      author: 'bob',
      note: 'clearer phrasing',
    });
    expect(saved).toContain('Saved correction on run b-llm');
    expect(saved).toContain('pii label reset to unreviewed');

    const details = await adminTools.getRun({ traceId: PASSING_TRACE_ID, runId: 'b-llm' });
    expect(details).toContain('labels: pii=unreviewed');
    expect(details).toContain('correction: by bob');
    expect(details).toContain('clearer phrasing');
    expect(details).toContain('history: 3 entries');

    await expect(
      adminTools.addCorrection({
        traceId: PASSING_TRACE_ID,
        runId: 'b-llm',
        author: 'bob',
      }),
    ).rejects.toThrow(TraceToolError);
  });

  it('extracts neutral model calls with getModelCall including joined toolResults', async () => {
    const joinedTraceId = 'joined-tool-trace';
    const traceDir = join(dir, 'traces', joinedTraceId);
    const payloadDir = join(traceDir, 'payloads');
    await mkdir(join(payloadDir, 'm-llm'), { recursive: true });
    await mkdir(join(payloadDir, 'm-tool'), { recursive: true });
    await writeFile(
      join(payloadDir, 'm-llm', 'input.json'),
      JSON.stringify({
        messages: [
          { role: 'system', content: 'You are a helpful agent.' },
          { role: 'user', content: 'Check order 99' },
        ],
      }),
    );
    await writeFile(
      join(payloadDir, 'm-llm', 'output.json'),
      JSON.stringify({
        generations: [
          [
            {
              text: '',
              message: {
                lc: 1,
                type: 'constructor',
                id: ['langchain_core', 'messages', 'AIMessage'],
                kwargs: {
                  content: '',
                  tool_calls: [{ name: 'lookup_order', args: { orderId: 99 }, id: 'call_99' }],
                },
              },
            },
          ],
        ],
      }),
    );
    await writeFile(
      join(payloadDir, 'm-tool', 'output.json'),
      JSON.stringify({ orderId: 99, status: 'delivered' }),
    );
    await writeFile(
      join(traceDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 1,
        traceId: joinedTraceId,
        rootRunId: 'm-root',
        name: 'OrderAgent',
        status: 'success',
        startTime: '2026-08-04T00:00:00.000Z',
        endTime: '2026-08-04T00:00:01.000Z',
        latencyMs: 1000,
        runCount: 3,
      }),
    );
    await writeFile(
      join(traceDir, 'runs.ndjson'),
      `${[
        {
          schemaVersion: 1,
          traceId: joinedTraceId,
          runId: 'm-root',
          type: 'agent',
          name: 'OrderAgent',
          status: 'success',
          startTime: '2026-08-04T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: joinedTraceId,
          runId: 'm-llm',
          parentRunId: 'm-root',
          type: 'chat_model',
          name: 'ChatOpenAI',
          model: 'gpt-4o-mini',
          provider: 'openai',
          status: 'success',
          startTime: '2026-08-04T00:00:00.100Z',
          tokens: { input: 100, output: 20 },
          inputRef: `traces/${joinedTraceId}/payloads/m-llm/input.json`,
          outputRef: `traces/${joinedTraceId}/payloads/m-llm/output.json`,
        },
        {
          schemaVersion: 1,
          traceId: joinedTraceId,
          runId: 'm-tool',
          parentRunId: 'm-root',
          type: 'tool',
          name: 'lookup_order',
          status: 'success',
          startTime: '2026-08-04T00:00:00.300Z',
          latencyMs: 150,
          outputRef: `traces/${joinedTraceId}/payloads/m-tool/output.json`,
          extra: { toolCallId: 'call_99' },
        },
      ]
        .map((run) => JSON.stringify(run))
        .join('\n')}\n`,
    );

    const full = await tools.getModelCall({
      traceId: joinedTraceId,
      runId: 'm-llm',
      includeToolOutputs: true,
    });
    expect(full).toContain('model_call openai/gpt-4o-mini [m-llm]');
    expect(full).toContain('systemPromptHash:');
    expect(full).toContain('toolResults: 1');
    const jsonPart = full.slice(full.indexOf('\n\n') + 2);
    const parsed = JSON.parse(jsonPart);
    expect(parsed.sourceTraceId).toBe(joinedTraceId);
    expect(parsed.sourceRunId).toBe('m-llm');
    expect(parsed.systemPromptHash).toBeTruthy();
    expect(parsed.toolResults).toHaveLength(1);
    expect(parsed.toolResults[0].toolCallId).toBe('call_99');
    expect(parsed.toolResults[0].output).toEqual({ orderId: 99, status: 'delivered' });

    const withoutOutputs = await tools.getModelCall({
      traceId: joinedTraceId,
      runId: 'm-llm',
      includeToolOutputs: false,
    });
    const parsedNoOutputs = JSON.parse(withoutOutputs.slice(withoutOutputs.indexOf('\n\n') + 2));
    expect(parsedNoOutputs.toolResults).toHaveLength(1);
    expect(parsedNoOutputs.toolResults[0].output).toBeUndefined();

    await expect(tools.getModelCall({ traceId: joinedTraceId, runId: 'm-tool' })).rejects.toThrow(
      'not a model call run',
    );
  });

  it('enforces export guards and exports JSONL via exportDataset', async () => {
    const adminTools = new TraceTools(api, { allowPiiApproval: true });

    // Unreviewed pii is refused by default with a clear TraceToolError
    await expect(
      adminTools.exportDataset({
        traceIds: [PASSING_TRACE_ID],
        format: 'openai-sft-jsonl',
      }),
    ).rejects.toThrow(/pii_not_approved/);

    // Approve PII on passing trace's model call
    await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });

    const exported = await adminTools.exportDataset({
      traceIds: [PASSING_TRACE_ID],
      format: 'openai-sft-jsonl',
    });
    expect(exported).toContain('Exported 1 record (openai-sft-jsonl) from 1 trace');
    expect(exported).toContain('sha256:');
    const jsonlLine = exported.split('\n\n')[1];
    expect(JSON.parse(jsonlLine).messages.length).toBeGreaterThanOrEqual(2);

    // Skip ineligible across both traces (failing trace has unreviewed pii)
    const skipped = await adminTools.exportDataset({
      traceIds: [PASSING_TRACE_ID, FAILING_TRACE_ID],
      format: 'neutral-jsonl',
      skipIneligible: true,
    });
    expect(skipped).toContain('Exported 1 record (neutral-jsonl) from 1 trace, skipped 1');
    expect(skipped).toContain('run a-llm: pii_not_approved');

    // Add correction, re-approve PII, and export preference-jsonl
    await adminTools.addCorrection({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      text: 'Checked order 42: it shipped.',
      author: 'alice',
    });
    await adminTools.labelRecord({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });
    const pref = await adminTools.exportDataset({
      traceIds: [PASSING_TRACE_ID],
      format: 'preference-jsonl',
    });
    expect(pref).toContain('Exported 1 record (preference-jsonl)');
    const prefRecord = JSON.parse(pref.split('\n\n')[1]);
    expect(prefRecord.chosen).toBeDefined();
    expect(prefRecord.rejected).toBeDefined();
  });

  it('writes exportDataset to outputPath + manifest and rejects oversized inline exports', async () => {
    await api.label({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });

    const outFile = join(dir, 'exports', 'nested', 'dataset.jsonl');
    const summary = await tools.exportDataset({
      traceIds: [PASSING_TRACE_ID],
      format: 'openai-sft-jsonl',
      outputPath: outFile,
    });
    expect(summary).toContain('Exported 1 record (openai-sft-jsonl)');
    expect(summary).toContain(`outputPath: ${outFile}`);
    expect(summary).toContain(`manifestPath: ${outFile}.manifest.json`);
    expect(summary).not.toContain('"messages"');

    const writtenJsonl = await readFile(outFile, 'utf-8');
    const writtenManifest = JSON.parse(await readFile(`${outFile}.manifest.json`, 'utf-8')) as {
      format: string;
      recordCount: number;
      sha256: string;
    };
    expect(writtenManifest.format).toBe('openai-sft-jsonl');
    expect(writtenManifest.recordCount).toBe(1);
    expect(createHash('sha256').update(writtenJsonl, 'utf8').digest('hex')).toBe(
      writtenManifest.sha256,
    );
    expect(JSON.parse(writtenJsonl).messages.length).toBeGreaterThanOrEqual(2);

    // Oversized inline export (without outputPath) throws TraceToolError instead of silent truncation
    await api.addCorrection({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      output: { text: 'x'.repeat(55_000) },
      author: 'alice',
    });
    await api.label({
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });

    await expect(
      tools.exportDataset({
        traceIds: [PASSING_TRACE_ID],
        format: 'openai-sft-jsonl',
      }),
    ).rejects.toThrow(/outputPath/);

    // Same oversized export succeeds when outputPath is provided
    const bigOutFile = join(dir, 'exports', 'big.jsonl');
    const bigSummary = await tools.exportDataset({
      traceIds: [PASSING_TRACE_ID],
      format: 'openai-sft-jsonl',
      outputPath: bigOutFile,
    });
    expect(bigSummary).toContain(`outputPath: ${bigOutFile}`);
    const bigJsonl = await readFile(bigOutFile, 'utf-8');
    expect(bigJsonl.length).toBeGreaterThan(55_000);
  });

  it('reads and updates project tag groups via getTagGroups and putTagGroups', async () => {
    const initial = await tools.getTagGroups({ projectId: 'proj-a' });
    expect(initial).toContain('projectId: proj-a  version: 0');
    expect(initial).toContain('- pii: [unreviewed, freeOfPII, containsPII, redacted]');

    const updated = await tools.putTagGroups({
      projectId: 'proj-a',
      groups: [
        { name: 'quality', values: ['good', 'bad'], description: 'Review verdict' },
        { name: 'issue', values: ['hallucination', 'tone'], multiple: true },
      ],
      updatedBy: 'alice',
    });
    expect(updated).toContain('version: 1');
    expect(updated).toContain('updatedBy: alice');
    expect(updated).toContain('- quality: [good, bad] — Review verdict');
    expect(updated).toContain('- issue: [hallucination, tone] (multiple)');

    const reloaded = await tools.getTagGroups({ projectId: 'proj-a' });
    expect(reloaded).toContain('version: 1');
    expect(reloaded).toContain('- quality: [good, bad]');

    // Attempting to alter built-in pii fails as TraceToolError
    await expect(
      tools.putTagGroups({
        projectId: 'proj-a',
        groups: [{ name: 'pii', values: ['only_one'] }],
      }),
    ).rejects.toThrow(TraceToolError);
  });

  it('pins and unpins traces via setTraceKeep', async () => {
    const pinned = await tools.setTraceKeep({
      traceId: PASSING_TRACE_ID,
      keep: true,
      author: 'alice',
      note: 'golden eval',
    });
    expect(pinned).toContain('Pinned trace');
    expect(pinned).toContain('keep=true');

    const listedPinned = await tools.listTraces({ limit: 5 });
    expect(listedPinned).toContain('[keep]');

    const unpinned = await tools.setTraceKeep({
      traceId: PASSING_TRACE_ID,
      keep: false,
      author: 'alice',
    });
    expect(unpinned).toContain('Unpinned trace');
    expect(unpinned).toContain('keep=false');

    const listedUnpinned = await tools.listTraces({ limit: 5 });
    expect(listedUnpinned).not.toContain('[keep]');
  });
});

describe('agent context and filtering', () => {
  async function writeMultiAgentTrace(traceId: string): Promise<void> {
    const traceDir = join(dir, 'traces', traceId);
    const payloadDir = join(traceDir, 'payloads');
    await mkdir(join(payloadDir, 'plan-llm'), { recursive: true });
    await mkdir(join(payloadDir, 'res-llm'), { recursive: true });

    await writeFile(
      join(payloadDir, 'plan-llm', 'input.json'),
      JSON.stringify({
        messages: [
          { role: 'system', content: 'You are the planner agent.' },
          { role: 'user', content: 'Plan the research.' },
        ],
      }),
    );
    await writeFile(
      join(payloadDir, 'plan-llm', 'output.json'),
      JSON.stringify({
        generations: [[{ text: 'Step 1: gather sources.' }]],
      }),
    );
    await writeFile(
      join(payloadDir, 'res-llm', 'input.json'),
      JSON.stringify({
        messages: [
          { role: 'system', content: 'You are the researcher agent.' },
          { role: 'user', content: 'Gather sources.' },
        ],
      }),
    );
    await writeFile(
      join(payloadDir, 'res-llm', 'output.json'),
      JSON.stringify({
        generations: [[{ text: 'Found 3 primary sources.' }]],
      }),
    );

    await writeFile(
      join(traceDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 1,
        traceId,
        rootRunId: 'sup-root',
        name: 'supervisor',
        status: 'success',
        startTime: '2026-08-05T00:00:00.000Z',
        endTime: '2026-08-05T00:00:02.000Z',
        latencyMs: 2000,
        runCount: 6,
      }),
    );

    const runs = [
      {
        schemaVersion: 1,
        traceId,
        runId: 'sup-root',
        type: 'agent',
        name: 'supervisor',
        status: 'success',
        startTime: '2026-08-05T00:00:00.000Z',
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'ag-planner',
        parentRunId: 'sup-root',
        type: 'agent',
        name: 'planner',
        status: 'success',
        startTime: '2026-08-05T00:00:00.100Z',
        agent: { name: 'supervisor', runId: 'sup-root' },
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'plan-llm',
        parentRunId: 'ag-planner',
        type: 'chat_model',
        name: 'planner · ChatOpenAI',
        model: 'gpt-4o-mini',
        provider: 'openai',
        status: 'success',
        startTime: '2026-08-05T00:00:00.200Z',
        tokens: { input: 60, output: 15 },
        tags: ['tier:primary'],
        metadata: { stage: 'plan' },
        agent: { name: 'planner', runId: 'ag-planner' },
        inputRef: `traces/${traceId}/payloads/plan-llm/input.json`,
        outputRef: `traces/${traceId}/payloads/plan-llm/output.json`,
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'ag-research',
        parentRunId: 'sup-root',
        type: 'agent',
        name: 'researcher',
        status: 'success',
        startTime: '2026-08-05T00:00:00.500Z',
        agent: { name: 'supervisor', runId: 'sup-root' },
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'res-llm',
        parentRunId: 'ag-research',
        type: 'chat_model',
        name: 'researcher · ChatOpenAI',
        model: 'gpt-4o-mini',
        provider: 'openai',
        status: 'success',
        startTime: '2026-08-05T00:00:00.600Z',
        tokens: { input: 80, output: 25 },
        tags: ['tier:worker'],
        metadata: { stage: 'search' },
        agent: { name: 'researcher', runId: 'ag-research' },
        inputRef: `traces/${traceId}/payloads/res-llm/input.json`,
        outputRef: `traces/${traceId}/payloads/res-llm/output.json`,
      },
      {
        schemaVersion: 1,
        traceId,
        runId: 'res-tool',
        parentRunId: 'ag-research',
        type: 'tool',
        name: 'web_search',
        status: 'success',
        startTime: '2026-08-05T00:00:00.800Z',
        agent: { name: 'researcher', runId: 'ag-research' },
      },
    ];
    await writeFile(
      join(traceDir, 'runs.ndjson'),
      `${runs.map((run) => JSON.stringify(run)).join('\n')}\n`,
    );
  }

  it('filters runs by agent in findRuns (explicit and inferred) and formats [agent: <name>] labels', async () => {
    const traceId = 'multi-agent-trace';
    await writeMultiAgentTrace(traceId);

    const plannerRuns = await tools.findRuns({ traceIds: [traceId], agent: 'planner' });
    expect(plannerRuns).toContain('1 matching run');
    expect(plannerRuns).toContain('[plan-llm]');
    expect(plannerRuns).toContain('[agent: planner]');
    expect(plannerRuns).not.toContain('[res-llm]');
    expect(plannerRuns).not.toContain('[res-tool]');

    // Case-insensitive and trimmed matching
    const researcherRuns = await tools.findRuns({ traceIds: [traceId], agent: '  RESEARCHER ' });
    expect(researcherRuns).toContain('2 matching runs');
    expect(researcherRuns).toContain('[res-llm]');
    expect(researcherRuns).toContain('[res-tool]');
    expect(researcherRuns).toContain('[agent: researcher]');
    expect(researcherRuns).not.toContain('[plan-llm]');

    // Historical trace without persisted run.agent still matches via ancestor inference
    const legacyTraceId = 'legacy-agent-trace';
    const legacyDir = join(dir, 'traces', legacyTraceId);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 1,
        traceId: legacyTraceId,
        rootRunId: 'legacy-root',
        name: 'LegacyAgent',
        status: 'success',
        startTime: '2026-08-06T00:00:00.000Z',
        runCount: 2,
      }),
    );
    await writeFile(
      join(legacyDir, 'runs.ndjson'),
      `${[
        {
          schemaVersion: 1,
          traceId: legacyTraceId,
          runId: 'legacy-root',
          type: 'agent',
          name: 'LegacyAgent',
          status: 'success',
          startTime: '2026-08-06T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId: legacyTraceId,
          runId: 'legacy-llm',
          parentRunId: 'legacy-root',
          type: 'chat_model',
          name: 'ChatOpenAI',
          status: 'success',
          startTime: '2026-08-06T00:00:00.100Z',
        },
      ]
        .map((run) => JSON.stringify(run))
        .join('\n')}\n`,
    );

    const legacyMatches = await tools.findRuns({
      traceIds: [legacyTraceId],
      type: ['chat_model'],
      agent: 'legacyagent',
    });
    expect(legacyMatches).toContain('[legacy-llm]');

    const legacyDetails = await tools.getRun({ traceId: legacyTraceId, runId: 'legacy-llm' });
    expect(legacyDetails).toContain('Agent: LegacyAgent (legacy-root)');
  });

  it('shows agent, runName, path, tags, and metadata in getRun and getModelCall', async () => {
    const traceId = 'multi-agent-details';
    await writeMultiAgentTrace(traceId);

    const runDetails = await tools.getRun({ traceId, runId: 'plan-llm' });
    expect(runDetails).toContain('[agent: planner]');
    expect(runDetails).toContain('Agent: planner (ag-planner)');
    expect(runDetails).toContain('path: supervisor › planner › planner · ChatOpenAI');

    const modelCall = await tools.getModelCall({ traceId, runId: 'plan-llm' });
    expect(modelCall).toContain('runName: planner · ChatOpenAI');
    expect(modelCall).toContain('agent: planner (ag-planner)');
    expect(modelCall).toContain('path: supervisor › planner');
    expect(modelCall).toContain('tags: tier:primary');
    expect(modelCall).toContain('metadata: stage=plan');
  });

  it('filters exportDataset by agent/runName before guards and reports byAgent in inline and file summaries', async () => {
    const traceId = 'multi-agent-export';
    await writeMultiAgentTrace(traceId);

    // Approve PII only on plan-llm; res-llm remains unreviewed.
    await api.label({
      traceId,
      runId: 'plan-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });

    // Filtering by agent: 'planner' excludes the unreviewed res-llm before PII guards run.
    const inlineExport = await tools.exportDataset({
      traceIds: [traceId],
      agent: 'planner',
      format: 'openai-sft-jsonl',
    });
    expect(inlineExport).toContain('Exported 1 record (openai-sft-jsonl) from 1 trace');
    expect(inlineExport).toContain('byAgent: planner=1');
    const inlineJsonl = inlineExport.split('\n\n')[1];
    expect(inlineJsonl).toContain('Plan the research.');
    expect(inlineJsonl).not.toContain('Gather sources.');

    // Filtering by runName also works cleanly.
    const byRunName = await tools.exportDataset({
      traceIds: [traceId],
      runName: 'planner · ChatOpenAI',
      format: 'neutral-jsonl',
    });
    expect(byRunName).toContain('Exported 1 record (neutral-jsonl) from 1 trace');
    expect(byRunName).toContain('byAgent: planner=1');

    // Now approve res-llm and export both agents to outputPath.
    await api.label({
      traceId,
      runId: 'res-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });

    const outFile = join(dir, 'exports', 'multi-agent.jsonl');
    const fileSummary = await tools.exportDataset({
      traceIds: [traceId],
      agent: ['planner', 'researcher'],
      format: 'openai-sft-jsonl',
      outputPath: outFile,
    });
    expect(fileSummary).toContain('Exported 2 records (openai-sft-jsonl) from 1 trace');
    expect(fileSummary).toContain('byAgent: planner=1, researcher=1');
    expect(fileSummary).toContain(`outputPath: ${outFile}`);
    expect(fileSummary).toContain('"agent":["planner","researcher"]');

    const manifest = JSON.parse(await readFile(`${outFile}.manifest.json`, 'utf-8')) as {
      byAgent: Record<string, number>;
      filter?: Record<string, unknown>;
    };
    expect(manifest.byAgent).toEqual({ planner: 1, researcher: 1 });
    expect(manifest.filter?.agent).toEqual(['planner', 'researcher']);
  });
});
