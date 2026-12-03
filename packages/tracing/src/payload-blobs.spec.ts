import { HumanMessage } from '@langchain/core/messages';
import { describe, expect, it, vi } from 'vitest';
import {
  extractPayloadBlobs,
  extractTraceIdFromPayloadRef,
  isPayloadBlobRef,
  isStoredMediaBlob,
  isValidTraceBlobRef,
  type PayloadBlobRef,
  resolvePayloadBlobs,
  type StoredMediaBlob,
} from './payload-blobs.js';

function createBlobStore() {
  const blobs = new Map<string, unknown>();
  const putBlob = vi.fn(async (path: string, value: unknown) => {
    blobs.set(path, JSON.parse(JSON.stringify(value)));
    return path;
  });
  const getJson = vi.fn(async (ref: string) => {
    if (!blobs.has(ref)) throw new Error(`Missing blob: ${ref}`);
    return blobs.get(ref);
  });
  return { blobs, putBlob, getJson };
}

describe('payload-blobs type guards', () => {
  it('recognizes PayloadBlobRef and rejects non-refs', () => {
    expect(
      isPayloadBlobRef({
        $m4trixBlob: 'traces/t1/payloads/_blobs/abc.json',
        kind: 'media',
        mediaType: 'image/png',
        bytes: 12,
        sha256: 'abc',
        encoding: 'base64',
      }),
    ).toBe(true);
    expect(
      isPayloadBlobRef({
        $m4trixBlob: 'traces/t1/payloads/_blobs/def.json',
        kind: 'part',
        mediaType: 'application/json',
        bytes: 2048,
        sha256: 'def',
        encoding: 'json',
      }),
    ).toBe(true);

    expect(isPayloadBlobRef(null)).toBe(false);
    expect(isPayloadBlobRef('string')).toBe(false);
    expect(isPayloadBlobRef([])).toBe(false);
    expect(isPayloadBlobRef({ $m4trixBlob: '', kind: 'media' })).toBe(false);
    expect(
      isPayloadBlobRef({
        $m4trixBlob: 'x',
        kind: 'other',
        mediaType: 'image/png',
        bytes: 1,
        sha256: 'a',
      }),
    ).toBe(false);
  });

  it('recognizes StoredMediaBlob and rejects non-blobs', () => {
    expect(
      isStoredMediaBlob({
        $m4trixBlobData: true,
        kind: 'media',
        mediaType: 'image/png',
        encoding: 'base64',
        data: 'AAAA',
        bytes: 3,
        sha256: 'abc',
      }),
    ).toBe(true);
    expect(isStoredMediaBlob(null)).toBe(false);
    expect(isStoredMediaBlob({ $m4trixBlobData: false })).toBe(false);
    expect(isStoredMediaBlob({ $m4trixBlobData: true, kind: 'part' })).toBe(false);
  });
});

describe('extractPayloadBlobs media extraction', () => {
  const pngBytes = Buffer.from('fake-png-binary-payload-1234');
  const pngBase64 = pngBytes.toString('base64');
  const pdfBytes = Buffer.from('%PDF-1.4\nfake-pdf-content');
  const pdfBase64 = pdfBytes.toString('base64');

  it('extracts standalone and wrapped data URL images and PDFs', async () => {
    const { blobs, putBlob } = createBlobStore();
    const input = {
      standalone: `data:image/png;base64,${pngBase64}`,
      openai: {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${pngBase64}`, detail: 'high' },
      },
      pdfWrapper: { url: `data:application/pdf;base64,${pdfBase64}` },
      plainTextDataUrl: `data:text/plain;base64,${Buffer.from('hello').toString('base64')}`,
    };

    const extracted = await extractPayloadBlobs(input, { traceId: 'trace-1', putBlob });

    expect(isPayloadBlobRef(extracted.standalone)).toBe(true);
    const pngRef = extracted.standalone as unknown as PayloadBlobRef;
    expect(pngRef).toMatchObject({
      $m4trixBlob: `traces/trace-1/payloads/_blobs/${pngRef.sha256}.json`,
      kind: 'media',
      mediaType: 'image/png',
      bytes: pngBytes.byteLength,
      encoding: 'base64',
    });

    // OpenAI wrapper keys preserved; identical PNG deduplicated to the same ref.
    expect(extracted.openai).toEqual({
      type: 'image_url',
      image_url: { url: pngRef, detail: 'high' },
    });

    // PDF extracted too.
    expect(isPayloadBlobRef(extracted.pdfWrapper.url)).toBe(true);
    const pdfRef = extracted.pdfWrapper.url as unknown as PayloadBlobRef;
    expect(pdfRef.mediaType).toBe('application/pdf');
    expect(pdfRef.bytes).toBe(pdfBytes.byteLength);

    // Unsupported data URLs stay untouched.
    expect(extracted.plainTextDataUrl).toBe(input.plainTextDataUrl);

    // Only 2 blobs written (PNG deduplicated across standalone + openai).
    expect(putBlob).toHaveBeenCalledTimes(2);
    const storedPng = blobs.get(pngRef.$m4trixBlob) as StoredMediaBlob;
    expect(isStoredMediaBlob(storedPng)).toBe(true);
    expect(storedPng).toMatchObject({
      $m4trixBlobData: true,
      kind: 'media',
      mediaType: 'image/png',
      encoding: 'base64',
      data: pngBase64,
      bytes: pngBytes.byteLength,
      sha256: pngRef.sha256,
    });
  });

  it('extracts Anthropic and LangChain base64 image and document blocks while preserving wrapper keys', async () => {
    const { putBlob } = createBlobStore();
    const input = [
      {
        type: 'image',
        cache_control: { type: 'ephemeral' },
        source: { type: 'base64', media_type: 'image/png', data: pngBase64 },
      },
      {
        type: 'document',
        title: 'Spec',
        source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 },
      },
      {
        type: 'document',
        source: {
          type: 'base64',
          media_type: 'text/plain',
          data: Buffer.from('hi').toString('base64'),
        },
      },
    ];

    const extracted = await extractPayloadBlobs(input, { traceId: 't2', putBlob });

    expect(extracted[0]).toMatchObject({
      type: 'image',
      cache_control: { type: 'ephemeral' },
      source: expect.objectContaining({
        kind: 'media',
        mediaType: 'image/png',
        bytes: pngBytes.byteLength,
      }),
    });
    expect(extracted[1]).toMatchObject({
      type: 'document',
      title: 'Spec',
      source: expect.objectContaining({
        kind: 'media',
        mediaType: 'application/pdf',
        bytes: pdfBytes.byteLength,
      }),
    });
    // Non-PDF text/plain document is not extracted.
    expect(extracted[2]).toEqual(input[2]);
    expect(putBlob).toHaveBeenCalledTimes(2);
  });

  it('extracts Bedrock Converse image and PDF document blocks (Uint8Array and base64) and deduplicates with data URLs', async () => {
    const { putBlob } = createBlobStore();
    const writtenHashes = new Set<string>();

    const first = await extractPayloadBlobs(
      { url: `data:image/png;base64,${pngBase64}` },
      { traceId: 't3', putBlob, writtenHashes },
    );
    const second = await extractPayloadBlobs(
      [
        { image: { format: 'png', source: { bytes: new Uint8Array(pngBytes) } } },
        {
          image: { format: 'jpg', source: { bytes: Buffer.from('jpeg-bytes').toString('base64') } },
        },
        {
          document: {
            format: 'pdf',
            name: 'report.pdf',
            source: { bytes: new Uint8Array(pdfBytes) },
          },
        },
        {
          document: {
            format: 'csv',
            name: 'data.csv',
            source: { bytes: new Uint8Array(Buffer.from('a,b\n1,2')) },
          },
        },
      ],
      { traceId: 't3', putBlob, writtenHashes },
    );

    const firstRef = first.url as unknown as PayloadBlobRef;
    expect(second[0]).toEqual({
      image: { format: 'png', source: firstRef },
    });
    expect(second[1]).toMatchObject({
      image: {
        format: 'jpg',
        source: expect.objectContaining({ kind: 'media', mediaType: 'image/jpeg' }),
      },
    });
    expect(second[2]).toMatchObject({
      document: {
        format: 'pdf',
        name: 'report.pdf',
        source: expect.objectContaining({
          kind: 'media',
          mediaType: 'application/pdf',
          bytes: pdfBytes.byteLength,
        }),
      },
    });
    // CSV document is untouched.
    expect(second[3]).toEqual(
      expect.objectContaining({ document: expect.objectContaining({ format: 'csv' }) }),
    );
    // PNG written once across both calls + JPEG + PDF = 3 total putBlob calls.
    expect(putBlob).toHaveBeenCalledTimes(3);
  });

  it('extracts media inside LangChain HumanMessage instances and skips when extractMedia is false', async () => {
    const { putBlob } = createBlobStore();
    const message = new HumanMessage({
      content: [
        { type: 'text', text: 'Describe this' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
      ],
    });

    const disabled = await extractPayloadBlobs([[message]], {
      traceId: 't4',
      extractMedia: false,
      putBlob,
    });
    expect(disabled[0][0]).toBe(message);
    expect(putBlob).not.toHaveBeenCalled();

    const extracted = await extractPayloadBlobs([[message]], {
      traceId: 't4',
      putBlob,
    });
    expect(putBlob).toHaveBeenCalledTimes(1);
    const serializedMsg = extracted[0][0] as unknown as {
      kwargs: { content: Array<{ image_url?: { url: unknown } }> };
    };
    expect(isPayloadBlobRef(serializedMsg.kwargs.content[1]?.image_url?.url)).toBe(true);
  });

  it('handles cyclic objects safely while still extracting media blobs', async () => {
    const { putBlob } = createBlobStore();
    const payload: Record<string, unknown> = {
      image: `data:image/png;base64,${pngBase64}`,
    };
    payload.self = payload;

    const extracted = await extractPayloadBlobs(payload, { traceId: 't-cycle', putBlob });
    expect(isPayloadBlobRef(extracted.image)).toBe(true);
    expect(putBlob).toHaveBeenCalledTimes(1);
  });
});

describe('extractPayloadBlobs part deduplication and resolvePayloadBlobs', () => {
  it('deduplicates large tools, toolConfig, system, and individual message objects across payloads', async () => {
    const { putBlob, getJson } = createBlobStore();
    const writtenHashes = new Set<string>();

    const largeTools = Array.from({ length: 10 }, (_, idx) => ({
      name: `tool_${idx}`,
      description: 'A detailed description of what this tool does in production workflows.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    }));
    const largeToolConfig = {
      tools: largeTools.map((tool) => ({ toolSpec: tool })),
      toolChoice: { auto: {} },
    };
    const largeSystem = [{ type: 'text', text: 'Follow these careful guidelines. '.repeat(50) }];
    const largeMessage = { role: 'user', content: 'Long user context. '.repeat(80) };
    const smallMessage = { role: 'assistant', content: 'Got it.' };

    const turn1 = {
      tools: largeTools,
      toolConfig: largeToolConfig,
      system: largeSystem,
      messages: [largeMessage, smallMessage],
    };
    // Turn 2 has identical tools/system/largeMessage (with reordered keys!) plus a new small message.
    const turn2 = {
      tools: largeTools,
      toolConfig: largeToolConfig,
      system: largeSystem,
      messages: [
        { content: largeMessage.content, role: largeMessage.role },
        smallMessage,
        { role: 'user', content: 'Follow-up question' },
      ],
    };

    const extracted1 = await extractPayloadBlobs(turn1, {
      traceId: 'trace-dedup',
      dedupeParts: true,
      putBlob,
      writtenHashes,
    });
    const extracted2 = await extractPayloadBlobs(turn2, {
      traceId: 'trace-dedup',
      dedupeParts: true,
      putBlob,
      writtenHashes,
    });

    expect(isPayloadBlobRef(extracted1.tools)).toBe(true);
    expect(isPayloadBlobRef(extracted1.toolConfig)).toBe(true);
    expect(isPayloadBlobRef(extracted1.system)).toBe(true);
    expect(isPayloadBlobRef(extracted1.messages[0])).toBe(true);
    expect(extracted1.messages[1]).toEqual(smallMessage);

    // Same refs across both turns, and putBlob was only called on turn 1 (4 blobs total).
    expect(extracted2.tools).toEqual(extracted1.tools);
    expect(extracted2.toolConfig).toEqual(extracted1.toolConfig);
    expect(extracted2.system).toEqual(extracted1.system);
    expect(extracted2.messages[0]).toEqual(extracted1.messages[0]);
    expect(putBlob).toHaveBeenCalledTimes(4);

    // Caller inputs were not mutated.
    expect(turn1.tools).toBe(largeTools);
    expect(turn1.messages[0]).toBe(largeMessage);

    // Resolving restores the exact original payload, memoizing repeated fetches.
    const resolved = await resolvePayloadBlobs({ first: extracted1, second: extracted2 }, getJson);
    expect(resolved.first).toEqual(turn1);
    expect(resolved.second).toEqual(turn2);
    // Only 4 unique part blobs fetched even though each appeared in both first & second.
    expect(getJson).toHaveBeenCalledTimes(4);
  });

  it('deduplicates large message objects inside 2D LangChain chat model inputs ([[msg]])', async () => {
    const { putBlob, getJson } = createBlobStore();
    const writtenHashes = new Set<string>();
    const bigMsg = new HumanMessage('Detailed prompt context '.repeat(60));
    const smallMsg = new HumanMessage('hi');

    const extracted = await extractPayloadBlobs([[bigMsg, smallMsg]], {
      traceId: 'trace-lc',
      dedupeParts: true,
      putBlob,
      writtenHashes,
    });

    expect(isPayloadBlobRef(extracted[0][0])).toBe(true);
    expect((extracted[0][0] as unknown as PayloadBlobRef).kind).toBe('part');
    expect(extracted[0][1]).toBe(smallMsg);

    const resolved = await resolvePayloadBlobs(extracted, getJson);
    expect(resolved[0][0]).toMatchObject({
      lc: 1,
      type: 'constructor',
      kwargs: expect.objectContaining({ content: 'Detailed prompt context '.repeat(60) }),
    });
  });

  it('extracts media before part-deduping messages and respects inlineMedia option when resolving', async () => {
    const { putBlob, getJson } = createBlobStore();
    const pngBase64 = Buffer.from('A'.repeat(2048)).toString('base64');

    const payload = {
      messages: [
        // Only large because of the image: after media extraction it shrinks below 1024 bytes.
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
          ],
        },
        // Still >= 1024 bytes even after media extraction -> becomes a part blob containing a media ref.
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Long caption '.repeat(120) },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
          ],
        },
      ],
    };

    const extracted = await extractPayloadBlobs(payload, {
      traceId: 'trace-mixed',
      extractMedia: true,
      dedupeParts: true,
      putBlob,
    });

    // Message 0 stayed inline with a media ref inside it.
    expect(isPayloadBlobRef(extracted.messages[0])).toBe(false);
    const msg0Url = (extracted.messages[0].content[0] as { image_url: { url: unknown } }).image_url
      .url;
    expect(isPayloadBlobRef(msg0Url)).toBe(true);
    expect((msg0Url as PayloadBlobRef).kind).toBe('media');

    // Message 1 became a part blob.
    expect(isPayloadBlobRef(extracted.messages[1])).toBe(true);
    expect((extracted.messages[1] as unknown as PayloadBlobRef).kind).toBe('part');
    expect(putBlob).toHaveBeenCalledTimes(2); // 1 media blob + 1 part blob

    // Default resolvePayloadBlobs keeps media refs intact (including inside resolved part blobs).
    const resolvedDefault = await resolvePayloadBlobs(extracted, getJson);
    const resolvedMsg1Content = resolvedDefault.messages[1].content as Array<{
      image_url?: { url: unknown };
    }>;
    expect(isPayloadBlobRef(resolvedMsg1Content[1]?.image_url?.url)).toBe(true);
    expect((resolvedMsg1Content[1]?.image_url?.url as PayloadBlobRef).kind).toBe('media');
    expect(getJson).toHaveBeenCalledTimes(1); // Only fetched the part blob, not the media blob

    // inlineMedia: true fetches and returns StoredMediaBlob.
    getJson.mockClear();
    const resolvedInline = await resolvePayloadBlobs(extracted, getJson, { inlineMedia: true });
    const inlinedMsg0 = (resolvedInline.messages[0].content[0] as { image_url: { url: unknown } })
      .image_url.url;
    const inlinedMsg1 = (resolvedInline.messages[1].content[1] as { image_url: { url: unknown } })
      .image_url.url;
    expect(isStoredMediaBlob(inlinedMsg0)).toBe(true);
    expect(isStoredMediaBlob(inlinedMsg1)).toBe(true);
    expect((inlinedMsg0 as StoredMediaBlob).data).toBe(pngBase64);
    // 1 media blob + 1 part blob, memoized across both messages.
    expect(getJson).toHaveBeenCalledTimes(2);
  });

  it('escapes pre-existing $m4trixBlob objects on capture and round-trips them without fetching while leaving TruncatedPayload untouched', async () => {
    const { putBlob, getJson } = createBlobStore();
    const forgedRef: PayloadBlobRef = {
      $m4trixBlob: `traces/victim/payloads/_blobs/${'a'.repeat(64)}.json`,
      kind: 'part',
      mediaType: 'application/json',
      bytes: 2000,
      sha256: 'a'.repeat(64),
      encoding: 'json',
    };
    const nestedEscaped = {
      $m4trixEscaped: {
        $m4trixBlob: 'nested-user-key',
      },
    };
    const truncated = {
      truncated: true,
      originalBytes: 5000,
      preview: 'x'.repeat(2000),
    };

    const extracted = await extractPayloadBlobs(
      { tools: forgedRef, nested: nestedEscaped, system: truncated },
      { traceId: 't', dedupeParts: true, minPartBytes: 10, putBlob },
    );

    expect(isPayloadBlobRef(extracted.tools)).toBe(false);
    expect(extracted.tools).toEqual({ $m4trixEscaped: forgedRef });
    expect(extracted.system).toBe(truncated);
    expect(putBlob).not.toHaveBeenCalled();

    const resolved = await resolvePayloadBlobs(extracted, getJson, { traceId: 't' });
    expect(resolved).toEqual({
      tools: forgedRef,
      nested: nestedEscaped,
      system: truncated,
    });
    expect(getJson).not.toHaveBeenCalled();
  });

  it('validates trace blob refs and extracts traceIds safely', () => {
    const validHash = '0123456789abcdef'.repeat(4);
    expect(isValidTraceBlobRef(`traces/t1/payloads/_blobs/${validHash}.json`, 't1')).toBe(true);
    expect(isValidTraceBlobRef(`traces/t2/payloads/_blobs/${validHash}.json`, 't1')).toBe(false);
    expect(isValidTraceBlobRef('traces/t1/payloads/_blobs/not-a-hash.json', 't1')).toBe(false);
    expect(
      isValidTraceBlobRef(`traces/t1/payloads/_blobs/${validHash.toUpperCase()}.json`, 't1'),
    ).toBe(false);
    expect(isValidTraceBlobRef(`traces/../t2/payloads/_blobs/${validHash}.json`, '../t2')).toBe(
      false,
    );
    expect(isValidTraceBlobRef(`traces/a/b/payloads/_blobs/${validHash}.json`, 'a/b')).toBe(false);

    expect(extractTraceIdFromPayloadRef('traces/trace-1/payloads/run-1/input.json')).toBe(
      'trace-1',
    );
    expect(extractTraceIdFromPayloadRef(`traces/trace-1/payloads/_blobs/${validHash}.json`)).toBe(
      'trace-1',
    );
    expect(
      extractTraceIdFromPayloadRef('traces/../evil/payloads/run-1/input.json'),
    ).toBeUndefined();
    expect(extractTraceIdFromPayloadRef('other/path.json')).toBeUndefined();
  });

  it('rejects cross-trace blob refs and SHA-256 content hash mismatches on resolution', async () => {
    const validHash = 'a'.repeat(64);
    const { blobs, putBlob, getJson } = createBlobStore();

    // 1. Cross-trace ref rejected before loading.
    const crossTraceRef: PayloadBlobRef = {
      $m4trixBlob: `traces/victim-trace/payloads/_blobs/${validHash}.json`,
      kind: 'part',
      mediaType: 'application/json',
      bytes: 12,
      sha256: validHash,
      encoding: 'json',
    };
    await expect(
      resolvePayloadBlobs({ secret: crossTraceRef }, getJson, { traceId: 'attacker-trace' }),
    ).rejects.toThrow(/outside trace/);
    expect(getJson).not.toHaveBeenCalled();

    // 2. Tampered part blob content rejected on SHA-256 mismatch.
    const extracted = await extractPayloadBlobs(
      { system: 'Original system prompt '.repeat(80) },
      { traceId: 't-hash', dedupeParts: true, putBlob },
    );
    const partRef = extracted.system as unknown as PayloadBlobRef;
    blobs.set(partRef.$m4trixBlob, 'Tampered content');
    await expect(resolvePayloadBlobs(extracted, getJson, { traceId: 't-hash' })).rejects.toThrow(
      /hash mismatch/i,
    );

    // 3. Tampered media blob content rejected on SHA-256 mismatch when inlineMedia is true.
    const mediaExtracted = await extractPayloadBlobs(
      { img: `data:image/png;base64,${Buffer.from('real-png').toString('base64')}` },
      { traceId: 't-hash', extractMedia: true, putBlob },
    );
    const mediaRef = mediaExtracted.img as unknown as PayloadBlobRef;
    const storedMedia = blobs.get(mediaRef.$m4trixBlob) as StoredMediaBlob;
    blobs.set(mediaRef.$m4trixBlob, {
      ...storedMedia,
      data: Buffer.from('tampered-png').toString('base64'),
    });
    await expect(
      resolvePayloadBlobs(mediaExtracted, getJson, { traceId: 't-hash', inlineMedia: true }),
    ).rejects.toThrow(/hash mismatch/i);
  });
});
