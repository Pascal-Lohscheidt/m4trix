import { describe, expect, it } from 'vitest';
import { DEFAULT_VIEWER_MODE, parseViewerUrlState, serializeViewerUrlState } from './url-state';

describe('parseViewerUrlState', () => {
  it('reads trace, run and view', () => {
    expect(parseViewerUrlState('?trace=t1&run=r1&view=tree')).toEqual({
      mode: 'traces',
      traceId: 't1',
      runId: 'r1',
      view: 'tree',
    });
  });

  it('reads workspace mode review and dataset', () => {
    expect(parseViewerUrlState('?mode=review')).toEqual({
      mode: 'review',
      traceId: null,
      runId: null,
      view: 'waterfall',
    });
    expect(parseViewerUrlState('?trace=t1&mode=dataset')).toEqual({
      mode: 'dataset',
      traceId: 't1',
      runId: null,
      view: 'waterfall',
    });
  });

  it('defaults to traces mode and waterfall with nothing selected', () => {
    expect(parseViewerUrlState('')).toEqual({
      mode: DEFAULT_VIEWER_MODE,
      traceId: null,
      runId: null,
      view: 'waterfall',
    });
  });

  it('ignores a run without a trace, unknown views, and unknown modes', () => {
    expect(parseViewerUrlState('?run=r1&view=flame&mode=unknown')).toEqual({
      mode: 'traces',
      traceId: null,
      runId: null,
      view: 'waterfall',
    });
  });
});

describe('serializeViewerUrlState', () => {
  it('writes selection and omits default view and default traces mode', () => {
    expect(
      serializeViewerUrlState({ mode: 'traces', traceId: 't1', runId: 'r1', view: 'waterfall' }),
    ).toBe('?trace=t1&run=r1');
    expect(
      serializeViewerUrlState({ mode: 'traces', traceId: 't1', runId: null, view: 'tree' }),
    ).toBe('?trace=t1&view=tree');
    expect(
      serializeViewerUrlState({ mode: 'traces', traceId: null, runId: null, view: 'waterfall' }),
    ).toBe('');
  });

  it('serializes non-default modes in fixed key order', () => {
    expect(
      serializeViewerUrlState({ mode: 'review', traceId: null, runId: null, view: 'waterfall' }),
    ).toBe('?mode=review');
    expect(
      serializeViewerUrlState({ mode: 'dataset', traceId: 't1', runId: 'r1', view: 'tree' }),
    ).toBe('?trace=t1&run=r1&view=tree&mode=dataset');
  });

  it('keeps unrelated params and clears stale viewer keys including mode', () => {
    expect(
      serializeViewerUrlState(
        { mode: 'traces', traceId: null, runId: 'r1', view: 'waterfall' },
        '?debug=1&trace=old&run=old&view=tree&mode=review',
      ),
    ).toBe('?debug=1');
  });

  it('writes viewer keys in a fixed order', () => {
    expect(
      serializeViewerUrlState(
        { mode: 'traces', traceId: 't2', runId: 'r2', view: 'tree' },
        '?mode=dataset&trace=t1&view=tree',
      ),
    ).toBe('?trace=t2&run=r2&view=tree');
  });

  it('round-trips through parse', () => {
    const state = {
      mode: 'review' as const,
      traceId: 'a b/c',
      runId: 'r&1',
      view: 'tree' as const,
    };
    expect(parseViewerUrlState(serializeViewerUrlState(state))).toEqual(state);
  });
});
