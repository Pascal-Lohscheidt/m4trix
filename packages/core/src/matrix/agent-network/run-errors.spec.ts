import { describe, expect, test } from 'vitest';
import { RunEndedError } from './run-errors.js';
import { agentFailureOutcome, type RunOutcome } from './run-lifecycle.js';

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

describe('RunEndedError', () => {
  test.each<[RunOutcome, string]>([
    [{ status: 'completed', payload: { reason: 'settled' } }, 'nothing was left to do in it'],
    [
      { status: 'completed', payload: { reason: 'agent', agentId: 'writer' } },
      'agent "writer" completed it',
    ],
    [
      { status: 'completed', payload: { reason: 'terminal-event', event: 'done' } },
      '"done" ends every run of this network (endsOn)',
    ],
    [
      { status: 'cancelled', payload: { reason: 'client-abort' } },
      'it was cancelled (client-abort)',
    ],
  ])('says how the run ended: %j', (outcome, text) => {
    const error = new RunEndedError('run-1', outcome, ['answer']);
    expect(error.message).toContain(text);
    expect(error).toMatchObject({ outcome, cause: undefined });
  });
});
