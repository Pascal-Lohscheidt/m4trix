import { describe, expect, test } from 'vitest';
import { AskFailedError } from './replies.js';
import { RunEndedError } from './run-errors.js';
import { agentFailureOutcome, limitExceededOutcome, type RunOutcome } from './run-lifecycle.js';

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
    expect(error.message).toBe(`Run ended without "answer": ${text}`);
    expect(error).toMatchObject({ runId: 'run-1', outcome, cause: undefined });
  });
});

describe('a run that failed because of one begun in it', () => {
  /** What waits for "done" of a run gets when `error` ended the agent "writer" in it. */
  const failedFor = (error: unknown) =>
    new RunEndedError('run', agentFailureOutcome('writer', error), ['done']);

  test.each([
    [0, 'it failed (agent-error): '],
    [1, 'it failed (agent-error) in a run begun in it: '],
    [2, 'it failed (agent-error) in a run 2 levels below it: '],
    [99, 'it failed (agent-error) in a run 99 levels below it: '],
  ])('names the failure it goes back to and not those in between: %i levels', (levels, how) => {
    let error = failedFor(new Error('library closed'));
    for (let level = 0; level < levels; level++) error = failedFor(error);

    expect(error.message).toBe(
      `Run ended without "done": ${how}agent "writer": library closed`,
    );
  });

  test('also when its agent waited with an ask for the one that began the other run', () => {
    const child = new RunEndedError('child', limitExceededOutcome('events', 3), ['text']);
    const error = failedFor(new AskFailedError('draft', 'critic', child));

    expect(error.message).toBe(
      'Run ended without "done": it failed (limit-exceeded) in a run begun in it: ' +
        'Run exceeded its maxEvents limit of 3',
    );
  });

  test('says which event did not come when the other run did not fail', () => {
    const cancelled = { status: 'cancelled', payload: { reason: 'requested' } } as const;

    expect(failedFor(new RunEndedError('child', cancelled, ['text'])).message).toBe(
      'Run ended without "done": it failed (agent-error): agent "writer": ' +
        'Run ended without "text": it was cancelled (requested)',
    );
  });

  test('takes errors that are their own cause', () => {
    const error: Error & { cause?: unknown } = new Error('again');
    error.cause = Object.assign(new Error('and again'), { cause: error });

    expect(failedFor(error).message).toBe(
      'Run ended without "done": it failed (agent-error): agent "writer": again',
    );
  });
});
