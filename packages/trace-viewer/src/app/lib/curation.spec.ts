import { describe, expect, it, vi } from 'vitest';
import { base64ToBlobUrl, effectiveRunAnnotationLabels } from './curation';

describe('base64ToBlobUrl', () => {
  it('decodes valid base64 into an object URL with the given media type', () => {
    let capturedBlob: Blob | undefined;
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      capturedBlob = obj as Blob;
      return 'blob:mock-url';
    });

    try {
      const url = base64ToBlobUrl(btoa('hello world'), 'application/pdf');
      expect(url).toBe('blob:mock-url');
      expect(capturedBlob).toBeInstanceOf(Blob);
      expect(capturedBlob?.type).toBe('application/pdf');
      expect(capturedBlob?.size).toBe(11);
    } finally {
      createSpy.mockRestore();
    }
  });

  it('returns null without throwing when base64 input is invalid', () => {
    expect(base64ToBlobUrl('!!!not-valid-base64!!!', 'application/pdf')).toBeNull();
    expect(base64ToBlobUrl('a', 'application/octet-stream')).toBeNull();
  });
});

describe('effectiveRunAnnotationLabels', () => {
  it('defaults pii to unreviewed when neither trace nor run sets pii', () => {
    expect(effectiveRunAnnotationLabels(undefined, undefined)).toEqual({ pii: 'unreviewed' });
    expect(effectiveRunAnnotationLabels({ labels: { split: 'train' } }, undefined)).toEqual({
      split: 'train',
      pii: 'unreviewed',
    });
  });

  it('merges non-pii groups with run overriding trace and null/unset inheriting trace', () => {
    expect(
      effectiveRunAnnotationLabels(
        { labels: { quality: 'good', split: 'train', task: 'support' } },
        { labels: { quality: 'bad', split: null } },
      ),
    ).toEqual({
      quality: 'bad',
      split: 'train',
      task: 'support',
      pii: 'unreviewed',
    });
  });

  it('enforces strictest pii precedence across trace and run annotations', () => {
    // containsPII beats freeOfPII regardless of which side sets it
    expect(
      effectiveRunAnnotationLabels(
        { labels: { pii: 'containsPII' } },
        { labels: { pii: 'freeOfPII' } },
      ),
    ).toEqual({ pii: 'containsPII' });
    expect(
      effectiveRunAnnotationLabels(
        { labels: { pii: 'freeOfPII' } },
        { labels: { pii: 'containsPII' } },
      ),
    ).toEqual({ pii: 'containsPII' });

    // unreviewed beats freeOfPII (e.g. after run correction resets run pii to unreviewed)
    expect(
      effectiveRunAnnotationLabels(
        { labels: { pii: 'freeOfPII' } },
        { labels: { pii: 'unreviewed' } },
      ),
    ).toEqual({ pii: 'unreviewed' });
    expect(
      effectiveRunAnnotationLabels(
        { labels: { pii: 'unreviewed' } },
        { labels: { pii: 'freeOfPII' } },
      ),
    ).toEqual({ pii: 'unreviewed' });

    // redacted beats freeOfPII
    expect(
      effectiveRunAnnotationLabels(
        { labels: { pii: 'redacted' } },
        { labels: { pii: 'freeOfPII' } },
      ),
    ).toEqual({ pii: 'redacted' });
    expect(
      effectiveRunAnnotationLabels(
        { labels: { pii: 'freeOfPII' } },
        { labels: { pii: 'redacted' } },
      ),
    ).toEqual({ pii: 'redacted' });

    // Single-side explicit pii is inherited
    expect(effectiveRunAnnotationLabels({ labels: { pii: 'freeOfPII' } }, undefined)).toEqual({
      pii: 'freeOfPII',
    });
    expect(effectiveRunAnnotationLabels(undefined, { labels: { pii: 'freeOfPII' } })).toEqual({
      pii: 'freeOfPII',
    });

    // Unknown pii values rank like unreviewed
    expect(
      effectiveRunAnnotationLabels({ labels: { pii: 'freeOfPII' } }, { labels: { pii: 'custom' } }),
    ).toEqual({ pii: 'custom' });
    expect(
      effectiveRunAnnotationLabels(
        { labels: { pii: 'containsPII' } },
        { labels: { pii: 'custom' } },
      ),
    ).toEqual({ pii: 'containsPII' });
  });
});
