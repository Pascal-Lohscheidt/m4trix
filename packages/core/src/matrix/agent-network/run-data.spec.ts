import { Effect } from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { noopRunTraceScope } from '../tracing/network-tracer.js';
import { ChannelName, ConfiguredChannel } from './channel.js';
import type { BegunRun } from './child-runs.js';
import { outcomeOf, resultOf, runDataOf, settingsIn } from './run-data.js';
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
  begun: undefined,
  agents: ['writer', 'editor'],
};

const channel = (name: string) => new ConfiguredChannel(ChannelName(name));
const begunBy = (tool?: { name: string; toolCallId: string }): BegunRun => ({
  trace: { parent: { runId: 'r0', agentId: 'writer', tool, scope: noopRunTraceScope() } },
  publishesTo: [],
  tasks: [],
  introduced: Effect.void,
});

describe('what the record of a run says of it', () => {
  it('has the ids, never what is in the event', () => {
    expect(runDataOf(plain)).toEqual({
      version: 1,
      start: { eventId: 'e1', name: 'question' },
      limits: { maxDepth: 100, maxEvents: 1000, maxRuns: 1000, maxTokens: null, maxCostUsd: null },
      timeouts: {},
      agents: ['writer', 'editor'],
    });
  });

  it('names as many agents as fit in some hundred bytes', () => {
    const agents = Array.from({ length: 1_000 }, (_, i) => `agent number ${i}`);
    const named = runDataOf({ ...plain, agents }).agents ?? [];
    expect(named).toEqual(agents.slice(0, named.length));
    expect(named.length).toBeGreaterThan(20);
    expect(JSON.stringify(named).length).toBeLessThan(600);
  });

  it('is the same once it was JSON, limits that are none included', () => {
    const data = runDataOf({
      ...plain,
      principalId: 'alice',
      until: new Set(['answer', 'refusal']),
      limits: resolveRunLimits({ maxDepth: Number.POSITIVE_INFINITY, maxCostUsd: 0.5 }),
      timeouts: { idleTimeout: Number.POSITIVE_INFINITY, maxDuration: '2 minutes' },
      begun: begunBy({ name: 'research', toolCallId: 't1' }),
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
      agents: ['writer', 'editor'],
    });
  });

  it('has the limits the run is to go on with in another process', () => {
    const timeouts = { idleTimeout: Number.POSITIVE_INFINITY, maxDuration: '2 minutes' } as const;
    const limits = resolveRunLimits({ maxCostUsd: 0.5 });
    const read = (run: Partial<Parameters<typeof runDataOf>[0]>) =>
      settingsIn(JSON.parse(JSON.stringify(runDataOf({ ...plain, limits, ...run }))));

    expect(read({ timeouts })).toEqual({
      limits,
      timeouts: { idleTimeout: Number.POSITIVE_INFINITY, maxDuration: 120_000 },
    });
    expect(read({}).timeouts).toEqual({});
  });

  it('names the agent alone when no tool and no event led to the run', () => {
    const { causationId: _none, ...meta } = event.meta;
    const run = { ...plain, event: { ...event, meta }, begun: begunBy() };
    expect(runDataOf(run).begunBy).toEqual({ agentId: 'writer' });
  });

  it('says where agents publish in it, and which are at work', () => {
    const [notes, tasks] = [channel('notes'), channel('tasks')];
    const begun = { ...begunBy(), publishesTo: [notes], tasks: [tasks], isAwaited: true };
    expect(runDataOf({ ...plain, begun })).toMatchObject({
      begunBy: { agentId: 'writer', isAwaited: true },
      within: { publishesTo: ['notes'], tasks: ['tasks'] },
    });
  });

  it('gives its limits and timeouts back', () => {
    const limits = resolveRunLimits({ maxDepth: Number.POSITIVE_INFINITY, maxTokens: 7 });
    const timeouts = { idleTimeout: Number.POSITIVE_INFINITY, maxDuration: 120_000 };
    expect(settingsIn(runDataOf({ ...plain, limits, timeouts }))).toEqual({ limits, timeouts });
    expect(settingsIn(runDataOf(plain)).timeouts).toEqual({});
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
