import { describe, expect, expectTypeOf, it } from 'vitest';
import { outcomeOf, resultOf, runDataOf } from './run-data.js';
import { type RunOutcome, resolveRunLimits, runEndEnvelope } from './run-lifecycle.js';

const event = {
  name: 'question',
  meta: { runId: 'r', contextId: 'c', eventId: 'e1', causationId: 'e0' },
  payload: { text: 'Hi' },
};
const plain = {
  event,
  principalId: undefined,
  until: undefined,
  limits: resolveRunLimits(),
  timeouts: {},
  begunBy: undefined,
};

describe('what the record of a run says of it', () => {
  it('has the ids, never what is in the event', () => {
    expect(runDataOf(plain)).toEqual({
      version: 1,
      start: { eventId: 'e1', name: 'question' },
      limits: { maxDepth: 100, maxEvents: 1000, maxRuns: 1000, maxTokens: null, maxCostUsd: null },
      timeouts: {},
    });
  });

  it('is the same once it was JSON, limits that are none included', () => {
    const data = runDataOf({
      ...plain,
      principalId: 'alice',
      until: new Set(['answer', 'refusal']),
      limits: resolveRunLimits({ maxDepth: Number.POSITIVE_INFINITY, maxCostUsd: 0.5 }),
      timeouts: { idleTimeout: Number.POSITIVE_INFINITY, maxDuration: '2 minutes' },
      begunBy: { agentId: 'writer', tool: { name: 'research', toolCallId: 't1' } },
    });

    expect(JSON.parse(JSON.stringify(data))).toEqual({
      version: 1,
      start: { eventId: 'e1', name: 'question' },
      principalId: 'alice',
      until: ['answer', 'refusal'],
      limits: { maxDepth: null, maxEvents: 1000, maxRuns: 1000, maxTokens: null, maxCostUsd: 0.5 },
      timeouts: { idleTimeout: null, maxDuration: 120_000 },
      begunBy: {
        agentId: 'writer',
        causationId: 'e0',
        tool: { name: 'research', toolCallId: 't1' },
      },
    });
  });

  it('names the agent alone when no tool and no event led to the run', () => {
    const { causationId: _none, ...meta } = event.meta;
    const begunBy = { agentId: 'writer', tool: undefined };
    expect(runDataOf({ ...plain, event: { ...event, meta }, begunBy }).begunBy).toEqual({
      agentId: 'writer',
    });
  });
});

describe('how a run ended, as another process reads it', () => {
  const outcomes: RunOutcome[] = [
    { status: 'completed', payload: { reason: 'terminal-event', event: 'answer' } },
    { status: 'cancelled', payload: { reason: 'requested' } },
    {
      status: 'failed',
      payload: { error: { name: 'TypeError', message: 'no', kind: 'agent-error' }, agentId: 'a' },
      error: new TypeError('no'),
    },
  ];

  it.each(outcomes)('$status', (outcome) => {
    const result = resultOf(runEndEnvelope(event.meta, outcome));
    const read = outcomeOf(JSON.parse(JSON.stringify(result)));
    // Of the error itself, what its payload says is all there is.
    if (read.status === 'failed') expect(read.error).toMatchObject({ name: 'TypeError' });
    expect({ ...read, error: undefined }).toEqual({ ...outcome, error: undefined });
    expectTypeOf(outcomeOf).returns.toEqualTypeOf<RunOutcome>();
  });

  it('only the event that ends it says so', () => {
    expect(resultOf(event)).toBeUndefined();
  });
});
