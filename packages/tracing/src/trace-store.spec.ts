import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PII_TAG_GROUP,
  DEFAULT_PROJECT_ID,
  extractPayloadBlobs,
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  isPayloadBlobRef,
  isStoredMediaBlob,
  mergeTraceAnnotation,
  type PatchRunAnnotationInput,
  type PatchTraceAnnotationInput,
  type PayloadStoreAdapter,
  RESERVED_CURATION_ANNOTATION_KEYS,
  readAnnotationHistory,
  readCorrection,
  readLabels,
  type StructureStoreAdapter,
  type Trace,
  type TraceRun,
  TraceStore,
} from './index.js';
import {
  S3_KEEP_TAG_KEY,
  S3PayloadStoreAdapter,
} from './storage-adapter/s3-payload-store-adapter.js';

describe('TraceStore', () => {
  it('composes structure and payload adapters behind the public API', async () => {
    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    const payloadStoreAdapter = new MemoryPayloadStoreAdapter();
    const store = TraceStore.of({ payloadStoreAdapter, structureStoreAdapter });
    const trace = makeTrace();
    const run = makeRun({ inputRef: 'traces/trace-1/payloads/run-1/input.json' });

    await store.upsertTrace(trace);
    await store.upsertRun(run);
    const ref = await store.putJsonPayload('traces/trace-1/payloads/run-1/input.json', {
      question: 'hello',
    });

    await expect(store.getTrace('trace-1')).resolves.toEqual({ trace, runs: [run] });
    await expect(store.getPayload(ref)).resolves.toEqual({ question: 'hello' });
    await expect(store.listTraces({ projectId: 'demo' })).resolves.toEqual({ traces: [trace] });
  });

  it('uses structure batch upserts when available', async () => {
    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    const store = TraceStore.of({
      payloadStoreAdapter: new MemoryPayloadStoreAdapter(),
      structureStoreAdapter,
    });
    const runs = [makeRun({ runId: 'run-1' }), makeRun({ runId: 'run-2' })];

    await store.upsertRunBatch(runs);

    expect(structureStoreAdapter.batchCalls).toEqual([runs]);
  });

  describe('curation workflows with FS adapters', () => {
    let root: string;
    let store: TraceStore;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'm4trix-trace-store-'));
      store = TraceStore.of({
        structureStoreAdapter: new FsStructureStoreAdapter({ path: root }),
        payloadStoreAdapter: new FsPayloadStoreAdapter({ path: root }),
      });
    });

    afterEach(async () => {
      await rm(root, { force: true, recursive: true });
    });

    it('records score changes in annotation.history while keeping TraceScore return values', async () => {
      await store.upsertTrace(makeTrace());
      await store.upsertRun(makeRun());

      const first = await store.score({
        traceId: 'trace-1',
        name: 'quality',
        value: 0.4,
        source: 'human',
        author: 'alice',
        comment: 'initial review',
      });
      expect(first).toMatchObject({ value: 0.4, source: 'human', author: 'alice' });

      const second = await store.score({
        traceId: 'trace-1',
        name: 'quality',
        value: 0.9,
        source: 'eval',
        author: 'bob',
      });
      expect(second).toMatchObject({ value: 0.9, source: 'eval', author: 'bob' });

      const record = await store.getTrace('trace-1');
      const history = readAnnotationHistory(record?.trace.annotation);
      expect(history).toHaveLength(2);
      expect(history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'score',
            target: 'quality',
            oldValue: null,
            newValue: first,
            author: 'alice',
            note: 'initial review',
          }),
          expect.objectContaining({
            kind: 'score',
            target: 'quality',
            oldValue: first,
            newValue: second,
            author: 'bob',
          }),
        ]),
      );

      // Run-level score also records history on the run.
      const runScore = await store.score({
        traceId: 'trace-1',
        runId: 'run-1',
        name: 'relevant',
        value: true,
        author: 'alice',
      });
      expect(runScore).toMatchObject({ value: true });
      const runHistory = readAnnotationHistory(
        (await store.getTrace('trace-1'))?.runs[0]?.annotation,
      );
      expect(runHistory).toHaveLength(1);
      expect(runHistory[0]).toMatchObject({
        kind: 'score',
        target: 'relevant',
        oldValue: null,
        newValue: runScore,
      });
    });

    it('manages project tag groups and validates labels against them', async () => {
      // Default v0 config when nothing has been stored yet.
      const initial = await store.getProjectTagGroups('demo');
      expect(initial).toMatchObject({
        schemaVersion: 1,
        projectId: 'demo',
        version: 0,
        groups: [BUILTIN_PII_TAG_GROUP],
      });

      // Defaults to DEFAULT_PROJECT_ID when omitted.
      const defaultProj = await store.getProjectTagGroups();
      expect(defaultProj.projectId).toBe(DEFAULT_PROJECT_ID);

      // Persist v1 and v2, checking monotonic version bumps.
      const v1 = await store.putProjectTagGroups({
        projectId: 'demo',
        groups: [
          { name: 'quality', values: ['good', 'bad'] },
          { name: 'issues', values: ['hallucination', 'tone'], multiple: true },
        ],
        updatedBy: 'alice',
      });
      expect(v1.version).toBe(1);
      expect(v1.groups.map((g) => g.name)).toEqual(['pii', 'quality', 'issues']);

      const v2 = await store.putProjectTagGroups({
        projectId: 'demo',
        groups: [
          { name: 'quality', values: ['good', 'ok', 'bad'] },
          { name: 'issues', values: ['hallucination', 'tone'], multiple: true },
        ],
        updatedBy: 'bob',
      });
      expect(v2.version).toBe(2);

      // Apply labels validated against the saved project tag groups.
      await store.upsertTrace(makeTrace({ traceId: 't1', projectId: 'demo' }));
      await store.upsertRun(makeRun({ traceId: 't1', runId: 'r1' }));

      await expect(
        store.label({ traceId: 't1', group: 'quality', value: 'invalid' }),
      ).rejects.toThrow(/Invalid value/);
      await expect(store.label({ traceId: 't1', group: 'pii', value: 'bogus' })).rejects.toThrow(
        /Invalid value/,
      );

      const labels = await store.label({
        traceId: 't1',
        group: 'quality',
        value: 'good',
        author: 'alice',
        note: 'looks great',
      });
      expect(labels).toEqual({ quality: 'good' });

      // Multi-value label on a single run.
      const runLabels = await store.label({
        traceId: 't1',
        runId: 'r1',
        group: 'issues',
        value: ['tone'],
        author: 'alice',
      });
      expect(runLabels).toEqual({ issues: ['tone'] });

      // Clearing a label removes it and records audit history.
      const cleared = await store.label({
        traceId: 't1',
        group: 'quality',
        value: null,
        author: 'bob',
      });
      expect(cleared).toEqual({});

      const history = readAnnotationHistory((await store.getTrace('t1'))?.trace.annotation);
      expect(history).toHaveLength(2);
      expect(history.map((h) => [h.kind, h.target, h.oldValue, h.newValue])).toEqual(
        expect.arrayContaining([
          ['label', 'quality', null, 'good'],
          ['label', 'quality', 'good', null],
        ]),
      );

      // Missing trace or run returns null.
      await expect(
        store.label({ traceId: 'missing', group: 'pii', value: 'freeOfPII' }),
      ).resolves.toBeNull();
      await expect(
        store.label({ traceId: 't1', runId: 'missing', group: 'pii', value: 'freeOfPII' }),
      ).resolves.toBeNull();
    });

    it('bulk-labels multiple traces in order and returns null for missing ones', async () => {
      await store.upsertTrace(makeTrace({ traceId: 't1', projectId: 'demo' }));
      await store.upsertTrace(makeTrace({ traceId: 't2', projectId: 'demo' }));

      const results = await store.bulkLabel({
        traceIds: ['t1', 'missing', 't2'],
        group: 'pii',
        value: 'freeOfPII',
        author: 'alice',
      });

      expect(results).toEqual([
        { traceId: 't1', labels: { pii: 'freeOfPII' } },
        { traceId: 'missing', labels: null },
        { traceId: 't2', labels: { pii: 'freeOfPII' } },
      ]);
      expect(readLabels((await store.getTrace('t2'))?.trace.annotation)).toEqual({
        pii: 'freeOfPII',
      });
    });

    it('stores output corrections, resets pii to unreviewed, and logs audit history', async () => {
      await store.upsertTrace(makeTrace());
      await store.upsertRun(makeRun());
      await store.label({
        traceId: 'trace-1',
        runId: 'run-1',
        group: 'pii',
        value: 'freeOfPII',
        author: 'alice',
      });

      await expect(
        store.addCorrection({
          traceId: 'trace-1',
          runId: 'run-1',
          output: { text: 'fixed' },
          author: '   ',
        }),
      ).rejects.toThrow(/author/);

      await expect(
        store.addCorrection({
          traceId: 'missing',
          runId: 'run-1',
          output: { text: 'fixed' },
          author: 'bob',
        }),
      ).resolves.toBeNull();

      await expect(
        store.addCorrection({
          traceId: 'trace-1',
          runId: 'missing',
          output: { text: 'fixed' },
          author: 'bob',
        }),
      ).resolves.toBeNull();

      const correction = await store.addCorrection({
        traceId: 'trace-1',
        runId: 'run-1',
        output: { text: 'corrected response', stopReason: 'end_turn' },
        author: 'bob',
        note: 'fixed hallucination',
      });

      expect(correction).toMatchObject({
        author: 'bob',
        note: 'fixed hallucination',
        outputRef: expect.stringMatching(/^traces\/trace-1\/payloads\/run-1\/correction-.+\.json$/),
      });
      if (!correction) throw new Error('expected correction to be returned');

      const savedOutput = await store.getPayload(correction.outputRef);
      expect(savedOutput).toEqual({ text: 'corrected response', stopReason: 'end_turn' });

      const updatedRun = (await store.getTrace('trace-1'))?.runs[0];
      expect(readCorrection(updatedRun?.annotation)).toEqual(correction);
      expect(readLabels(updatedRun?.annotation)).toEqual({ pii: 'unreviewed' });

      const history = readAnnotationHistory(updatedRun?.annotation);
      expect(history).toHaveLength(3);
      expect(history.map((entry) => [entry.kind, entry.target, entry.newValue])).toEqual(
        expect.arrayContaining([
          ['label', 'pii', 'freeOfPII'],
          ['correction', 'correction', correction],
          ['label', 'pii', 'unreviewed'],
        ]),
      );
    });

    it('transparently resolves part blobs in getPayload while keeping media refs intact by default', async () => {
      const pngBase64 = Buffer.from('fake-png-bytes').toString('base64');
      const longSystem = 'S'.repeat(2000);
      const original = {
        system: longSystem,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
            ],
          },
        ],
      };

      const extracted = await extractPayloadBlobs(original, {
        traceId: 'trace-1',
        extractMedia: true,
        dedupeParts: true,
        minPartBytes: 100,
        putBlob: (path, value) => store.putJsonPayload(path, value),
      });
      const ref = await store.putJsonPayload('traces/trace-1/payloads/run-1/input.json', extracted);

      // Raw read with resolveBlobs: false returns the part ref untouched.
      const raw = await store.getPayload<{ system: unknown }>(ref, { resolveBlobs: false });
      expect(isPayloadBlobRef(raw.system)).toBe(true);

      // Default read resolves part blobs while preserving media refs for viewers.
      const resolved = await store.getPayload<{
        system: string;
        messages: Array<{ content: Array<{ image_url: { url: unknown } }> }>;
      }>(ref);
      expect(resolved.system).toBe(longSystem);
      expect(isPayloadBlobRef(resolved.messages[0].content[0].image_url.url)).toBe(true);

      // inlineMedia: true also resolves media blobs into StoredMediaBlob objects.
      const withMedia = await store.getPayload<{
        system: string;
        messages: Array<{ content: Array<{ image_url: { url: unknown } }> }>;
      }>(ref, { inlineMedia: true });
      expect(withMedia.system).toBe(longSystem);
      expect(isStoredMediaBlob(withMedia.messages[0].content[0].image_url.url)).toBe(true);
    });
  });

  it('propagates setTraceKeep to payload store setKeepTag including nested blobs and falls back cleanly on custom adapters', async () => {
    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    const keepTags = new Map<string, boolean>();
    const payloadStoreAdapter = new MemoryPayloadStoreAdapter(keepTags);
    const store = TraceStore.of({ structureStoreAdapter, payloadStoreAdapter });

    const pngBase64 = Buffer.from('tiny-png').toString('base64');
    const nestedInput = await extractPayloadBlobs(
      {
        system: 'X'.repeat(2000),
        messages: [
          {
            role: 'user',
            content: `data:image/png;base64,${pngBase64}`,
            pad: 'Y'.repeat(1500),
          },
        ],
      },
      {
        traceId: 'trace-1',
        extractMedia: true,
        dedupeParts: true,
        minPartBytes: 100,
        putBlob: (path, value) => store.putJsonPayload(path, value),
      },
    );

    const inputRef = await store.putJsonPayload(
      'traces/trace-1/payloads/run-1/input.json',
      nestedInput,
    );
    const outputRef = await store.putJsonPayload('traces/trace-1/payloads/run-1/output.json', {
      text: 'ok',
    });
    const eventsRef = await store.putJsonPayload('traces/trace-1/payloads/run-1/events.json', [
      { name: 'tick', time: '2026-01-01T00:00:00.000Z' },
    ]);

    await store.upsertTrace(makeTrace());
    await store.upsertRun(makeRun({ inputRef, outputRef, eventsRef }));
    const correction = await store.addCorrection({
      traceId: 'trace-1',
      runId: 'run-1',
      output: { text: 'better' },
      author: 'alice',
    });

    // MemoryStructureStoreAdapter lacks `setTraceKeep` and `putProjectTagGroups`.
    await expect(
      store.putProjectTagGroups({ groups: [{ name: 'q', values: ['a'] }] }),
    ).rejects.toThrow(/does not support project tag groups/);

    const kept = await store.setTraceKeep({
      traceId: 'trace-1',
      keep: true,
      author: 'alice',
      note: 'golden example',
    });
    expect(kept?.keep).toBe(true);
    expect(kept?.annotation?.keep).toBe(true);
    expect(readAnnotationHistory(kept?.annotation)).toContainEqual(
      expect.objectContaining({
        kind: 'keep',
        target: 'keep',
        oldValue: false,
        newValue: true,
        author: 'alice',
        note: 'golden example',
      }),
    );

    // Every top-level payload ref, correction ref, deduped part blob, and nested media blob was tagged!
    if (!correction) throw new Error('expected correction to be returned');
    expect(keepTags.get(inputRef)).toBe(true);
    expect(keepTags.get(outputRef)).toBe(true);
    expect(keepTags.get(eventsRef)).toBe(true);
    expect(keepTags.get(correction.outputRef)).toBe(true);
    expect(keepTags.size).toBe(payloadStoreAdapter.payloadCount());

    // Unkeeping clears all tags and records history.
    const unkept = await store.setTraceKeep({ traceId: 'trace-1', keep: false, author: 'bob' });
    expect(unkept?.keep).toBeUndefined();
    expect(unkept?.annotation?.keep).toBeNull();
    for (const val of keepTags.values()) {
      expect(val).toBe(false);
    }

    // Missing trace returns null.
    await expect(store.setTraceKeep({ traceId: 'missing', keep: true })).resolves.toBeNull();
  });

  it('rejects direct patching of reserved curation keys and preserves them on merge: false', async () => {
    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    const payloadStoreAdapter = new MemoryPayloadStoreAdapter();
    const store = TraceStore.of({ structureStoreAdapter, payloadStoreAdapter });

    expect(RESERVED_CURATION_ANNOTATION_KEYS).toEqual(['labels', 'history', 'correction', 'keep']);

    await store.upsertTrace(makeTrace());
    await store.upsertRun(makeRun());

    // Populate reserved curation keys through dedicated APIs.
    await store.label({ traceId: 'trace-1', group: 'pii', value: 'freeOfPII', author: 'alice' });
    await store.setTraceKeep({ traceId: 'trace-1', keep: true, author: 'alice' });
    await store.addCorrection({
      traceId: 'trace-1',
      runId: 'run-1',
      output: { text: 'fixed' },
      author: 'alice',
    });
    await store.patchTraceAnnotation({ traceId: 'trace-1', annotation: { custom: 'old' } });
    await store.patchRunAnnotation({
      traceId: 'trace-1',
      runId: 'run-1',
      annotation: { note: 'old-note' },
    });

    // Reject direct patches touching any reserved key on traces or runs.
    for (const key of RESERVED_CURATION_ANNOTATION_KEYS) {
      await expect(
        store.patchTraceAnnotation({ traceId: 'trace-1', annotation: { [key]: 'forged' } }),
      ).rejects.toThrow(/reserved curation annotation key/i);
      await expect(
        store.patchRunAnnotation({
          traceId: 'trace-1',
          runId: 'run-1',
          annotation: { [key]: null },
        }),
      ).rejects.toThrow(/reserved curation annotation key/i);
    }

    // merge: false replaces custom keys while preserving reserved curation keys.
    const replacedTrace = await store.patchTraceAnnotation({
      traceId: 'trace-1',
      annotation: { replacement: true },
      merge: false,
    });
    expect(replacedTrace?.annotation).toMatchObject({
      replacement: true,
      keep: true,
      labels: { pii: 'freeOfPII' },
      history: expect.any(Object),
    });
    expect(replacedTrace?.annotation).not.toHaveProperty('custom');

    const replacedRun = await store.patchRunAnnotation({
      traceId: 'trace-1',
      runId: 'run-1',
      annotation: {},
      merge: false,
    });
    expect(replacedRun?.annotation).toMatchObject({
      correction: expect.objectContaining({ author: 'alice' }),
      labels: { pii: 'unreviewed' },
      history: expect.any(Object),
    });
    expect(replacedRun?.annotation).not.toHaveProperty('note');
  });

  it('bounds setKeepTag concurrency, orders pin/unpin safely, tags post-pin corrections, and ignores forged cross-trace blob refs', async () => {
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let failTagging = false;
    let failStructureKeep = false;
    const taggedRefs = new Map<string, boolean>();

    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    structureStoreAdapter.setTraceKeep = vi.fn(async ({ traceId, keep }) => {
      events.push(`structure:${keep}`);
      if (failStructureKeep) throw new Error('structure failed');
      const record = await structureStoreAdapter.getTrace(traceId);
      if (!record) return null;
      const next: Trace = { ...record.trace };
      if (keep) next.keep = true;
      else delete next.keep;
      await structureStoreAdapter.upsertTrace(next);
      return next;
    });

    const payloadStoreAdapter = new MemoryPayloadStoreAdapter();
    payloadStoreAdapter.setKeepTag = vi.fn(async (ref: string, keep: boolean) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push(`tag:${keep}`);
      try {
        await new Promise((r) => setTimeout(r, 2));
        if (failTagging) throw new Error('s3 tagging failed');
        taggedRefs.set(ref, keep);
      } finally {
        inFlight -= 1;
      }
    });

    const store = TraceStore.of({ structureStoreAdapter, payloadStoreAdapter });
    await store.upsertTrace(makeTrace());

    // Create 24 runs (> 16 concurrency bound) plus a forged cross-trace ref inside run-0's payload.
    const forgedOtherRef = `traces/other-trace/payloads/_blobs/${'b'.repeat(64)}.json`;
    await store.putJsonPayload(forgedOtherRef, { secret: 'victim' });
    for (let i = 0; i < 24; i++) {
      const ref = await store.putJsonPayload(
        `traces/trace-1/payloads/run-${i}/input.json`,
        i === 0
          ? {
              forged: {
                $m4trixBlob: forgedOtherRef,
                kind: 'part',
                mediaType: 'application/json',
                bytes: 12,
                sha256: 'b'.repeat(64),
              },
            }
          : { i },
      );
      await store.upsertRun(makeRun({ runId: `run-${i}`, inputRef: ref }));
    }

    // getPayload refuses to resolve forged cross-trace blob ref.
    await expect(store.getPayload('traces/trace-1/payloads/run-0/input.json')).rejects.toThrow(
      /outside trace/,
    );

    // 1. On keep=true failure in S3 tagging, structure store is NOT updated.
    failTagging = true;
    await expect(store.setTraceKeep({ traceId: 'trace-1', keep: true })).rejects.toThrow(
      /s3 tagging failed/,
    );
    expect(structureStoreAdapter.setTraceKeep).not.toHaveBeenCalled();
    expect((await store.getTrace('trace-1'))?.trace.keep).toBeUndefined();

    // Wait for sibling in-flight tagging timers from the failed batch to settle.
    await new Promise((r) => setTimeout(r, 15));

    // 2. On keep=true success, all tags run BEFORE structure update and concurrency is bounded to 16.
    failTagging = false;
    events.length = 0;
    maxInFlight = 0;
    await store.setTraceKeep({ traceId: 'trace-1', keep: true });
    expect(maxInFlight).toBe(16);
    expect(events.at(-1)).toBe('structure:true');
    // Forged cross-trace blob ref was never tagged.
    expect(taggedRefs.has(forgedOtherRef)).toBe(false);
    expect(taggedRefs.size).toBe(24);

    // 3. Adding a correction on a pinned trace immediately tags the new correction payload.
    const correction = await store.addCorrection({
      traceId: 'trace-1',
      runId: 'run-0',
      output: { text: 'post-pin fix' },
      author: 'alice',
    });
    if (!correction) throw new Error('expected correction');
    expect(taggedRefs.get(correction.outputRef)).toBe(true);

    // 4. On keep=false failure in structure store, payloads are NOT untagged.
    events.length = 0;
    failStructureKeep = true;
    await expect(store.setTraceKeep({ traceId: 'trace-1', keep: false })).rejects.toThrow(
      /structure failed/,
    );
    expect(events).toEqual(['structure:false']);
    expect(taggedRefs.get(correction.outputRef)).toBe(true);

    // 5. On keep=false success, structure store updates BEFORE payloads are untagged.
    failStructureKeep = false;
    events.length = 0;
    await store.setTraceKeep({ traceId: 'trace-1', keep: false });
    expect(events[0]).toBe('structure:false');
    expect(taggedRefs.get(correction.outputRef)).toBe(false);
  });

  it('bulkSetTraceKeep pins/unpins traces, deduplicates trimmed IDs in order, propagates S3 m4trix-keep tags, and writes audit history', async () => {
    const objects = new Map<string, Uint8Array>();
    const tags = new Map<string, Array<{ Key: string; Value: string }>>();
    const s3Client = {
      send: vi.fn(
        async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = command.constructor.name;
          const input = command.input;
          if (name === 'PutObjectCommand') {
            const key = input.Key as string;
            const body = input.Body;
            objects.set(
              key,
              body instanceof Buffer ? body : new TextEncoder().encode(String(body)),
            );
            if (typeof input.Tagging === 'string' && input.Tagging.length > 0) {
              tags.set(
                key,
                [...new URLSearchParams(input.Tagging).entries()].map(([Key, Value]) => ({
                  Key,
                  Value,
                })),
              );
            }
            return {};
          }
          if (name === 'GetObjectCommand') {
            const bytes = objects.get(input.Key as string);
            return {
              Body: {
                transformToString: async () => new TextDecoder().decode(bytes),
              },
            };
          }
          if (name === 'GetObjectTaggingCommand') {
            return {
              TagSet: (tags.get(input.Key as string) ?? []).map((tag) => ({ ...tag })),
            };
          }
          if (name === 'PutObjectTaggingCommand') {
            const tagging = input.Tagging as { TagSet?: Array<{ Key: string; Value: string }> };
            tags.set(input.Key as string, tagging.TagSet ?? []);
            return {};
          }
          throw new Error(`Unexpected S3 command: ${name}`);
        },
      ),
    } as unknown as S3Client;

    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    const payloadStoreAdapter = new S3PayloadStoreAdapter({
      bucket: 'trace-payloads',
      client: s3Client,
    });
    const store = TraceStore.of({ structureStoreAdapter, payloadStoreAdapter });

    const ref1 = await store.putJsonPayload('traces/t1/payloads/r1/input.json', { q: 'one' });
    const ref2 = await store.putJsonPayload('traces/t2/payloads/r2/input.json', { q: 'two' });
    await store.upsertTrace(makeTrace({ traceId: 't1', rootRunId: 'r1' }));
    await store.upsertRun(makeRun({ traceId: 't1', runId: 'r1', inputRef: ref1 }));
    await store.upsertTrace(makeTrace({ traceId: 't2', rootRunId: 'r2' }));
    await store.upsertRun(makeRun({ traceId: 't2', runId: 'r2', inputRef: ref2 }));

    const pinned = await store.bulkSetTraceKeep({
      traceIds: ['  t1  ', '', '   ', 'missing', 't2', 't1'],
      keep: true,
      author: 'alice',
      note: 'retain eval batch',
    });

    expect(pinned).toEqual([
      { traceId: 't1', keep: true },
      { traceId: 'missing', keep: null },
      { traceId: 't2', keep: true },
    ]);
    expect(tags.get(ref1)).toEqual([{ Key: S3_KEEP_TAG_KEY, Value: 'true' }]);
    expect(tags.get(ref2)).toEqual([{ Key: S3_KEEP_TAG_KEY, Value: 'true' }]);

    for (const traceId of ['t1', 't2']) {
      const history = readAnnotationHistory((await store.getTrace(traceId))?.trace.annotation);
      expect(history).toEqual([
        expect.objectContaining({
          kind: 'keep',
          target: 'keep',
          oldValue: false,
          newValue: true,
          author: 'alice',
          note: 'retain eval batch',
        }),
      ]);
    }

    const unpinned = await store.bulkSetTraceKeep({
      traceIds: ['t2', 't1'],
      keep: false,
      author: 'bob',
    });

    expect(unpinned).toEqual([
      { traceId: 't2', keep: false },
      { traceId: 't1', keep: false },
    ]);
    expect(tags.get(ref1)).toEqual([{ Key: S3_KEEP_TAG_KEY, Value: 'false' }]);
    expect(tags.get(ref2)).toEqual([{ Key: S3_KEEP_TAG_KEY, Value: 'false' }]);

    const t1History = readAnnotationHistory((await store.getTrace('t1'))?.trace.annotation);
    expect(t1History).toHaveLength(2);
    expect(t1History).toContainEqual(
      expect.objectContaining({
        kind: 'keep',
        target: 'keep',
        oldValue: true,
        newValue: false,
        author: 'bob',
      }),
    );

    // Empty / whitespace-only list returns immediately.
    await expect(store.bulkSetTraceKeep({ traceIds: ['  ', ''], keep: true })).resolves.toEqual([]);
  });

  it('bounds bulkSetTraceKeep concurrency to 8 while preserving result order', async () => {
    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    let inFlight = 0;
    let maxInFlight = 0;
    structureStoreAdapter.setTraceKeep = vi.fn(async ({ traceId, keep }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 2));
        const record = await structureStoreAdapter.getTrace(traceId);
        if (!record) return null;
        const next: Trace = { ...record.trace };
        if (keep) next.keep = true;
        else delete next.keep;
        await structureStoreAdapter.upsertTrace(next);
        return next;
      } finally {
        inFlight -= 1;
      }
    });

    const store = TraceStore.of({
      structureStoreAdapter,
      payloadStoreAdapter: new MemoryPayloadStoreAdapter(),
    });
    const traceIds = Array.from({ length: 20 }, (_, i) => `trace-${i}`);
    for (const traceId of traceIds) {
      await store.upsertTrace(makeTrace({ traceId }));
    }

    const results = await store.bulkSetTraceKeep({ traceIds, keep: true, author: 'alice' });
    expect(maxInFlight).toBe(8);
    expect(results).toEqual(traceIds.map((traceId) => ({ traceId, keep: true })));
  });
});

class MemoryStructureStoreAdapter implements StructureStoreAdapter {
  readonly batchCalls: TraceRun[][] = [];
  setTraceKeep?: StructureStoreAdapter['setTraceKeep'];
  private readonly traces = new Map<string, Trace>();
  private readonly runs = new Map<string, TraceRun>();

  async upsertTrace(trace: Trace): Promise<void> {
    this.traces.set(trace.traceId, trace);
  }

  async upsertRun(run: TraceRun): Promise<void> {
    this.runs.set(run.runId, run);
  }

  async upsertRunBatch(runs: TraceRun[]): Promise<void> {
    this.batchCalls.push(runs);
    for (const run of runs) {
      this.runs.set(run.runId, run);
    }
  }

  async getTrace(traceId: string): Promise<{ trace: Trace; runs: TraceRun[] } | null> {
    const trace = this.traces.get(traceId);
    if (!trace) return null;

    return {
      trace,
      runs: [...this.runs.values()].filter((run) => run.traceId === traceId),
    };
  }

  async listTraces(): Promise<{ traces: Trace[] }> {
    return { traces: [...this.traces.values()] };
  }

  async patchTraceAnnotation(input: PatchTraceAnnotationInput): Promise<Trace | null> {
    const trace = this.traces.get(input.traceId);
    if (!trace) return null;
    const annotation = mergeTraceAnnotation(
      trace.annotation,
      input.annotation,
      input.merge ?? true,
    );
    const updated = { ...trace, annotation };
    if (annotation === undefined) delete updated.annotation;
    this.traces.set(input.traceId, updated);
    return updated;
  }

  async patchRunAnnotation(input: PatchRunAnnotationInput): Promise<TraceRun | null> {
    const run = this.runs.get(input.runId);
    if (!run || run.traceId !== input.traceId) return null;
    const annotation = mergeTraceAnnotation(run.annotation, input.annotation, input.merge ?? true);
    const updated = { ...run, annotation };
    if (annotation === undefined) delete updated.annotation;
    this.runs.set(input.runId, updated);
    return updated;
  }
}

class MemoryPayloadStoreAdapter implements PayloadStoreAdapter {
  private readonly payloads = new Map<string, unknown>();
  setKeepTag: ((ref: string, keep: boolean) => Promise<void>) | undefined;

  constructor(keepTags?: Map<string, boolean>) {
    if (keepTags) {
      this.setKeepTag = vi.fn(async (ref: string, keep: boolean) => {
        keepTags.set(ref, keep);
      });
    }
  }

  payloadCount(): number {
    return this.payloads.size;
  }

  async putJson(path: string, value: unknown): Promise<string> {
    this.payloads.set(path, value);
    return path;
  }

  async getJson<T = unknown>(ref: string): Promise<T> {
    return this.payloads.get(ref) as T;
  }
}

function makeTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    rootRunId: 'run-1',
    projectId: 'demo',
    name: 'Trace 1',
    status: 'running',
    startTime: '2026-01-01T00:00:00.000Z',
    runCount: 1,
    ...overrides,
  };
}

function makeRun(overrides: Partial<TraceRun> = {}): TraceRun {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    runId: 'run-1',
    type: 'chain',
    name: 'Run 1',
    status: 'running',
    startTime: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}
