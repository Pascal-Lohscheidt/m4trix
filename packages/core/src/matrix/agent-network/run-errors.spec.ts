import { expect, test } from 'vitest';
import { RunEndedError } from './run-errors.js';
import { agentFailureOutcome } from './run-lifecycle.js';

test('a run that failed since one below it did says so once per level, not twice', () => {
  let error: unknown = new Error('library closed');
  for (let level = 0; level < 12; level++) {
    const next = new RunEndedError(`run-${level}`, agentFailureOutcome('writer', error), ['done']);
    expect(next.cause).toBe(error);
    error = next;
  }
  const json = JSON.stringify(error);
  expect(json.match(/"runId"/g)).toHaveLength(12);
  expect(Object.keys(error as object)).not.toContain('cause');
});

test('one that was cancelled has no cause', () => {
  const outcome = { status: 'cancelled', payload: { reason: 'requested' } } as const;
  expect(new RunEndedError('run', outcome, ['done']).cause).toBeUndefined();
});
