import { expect, it, vi } from 'vitest';
import { recallAnswer } from './child-answer.js';
import { triggerOf } from './child-ended.js';
import type { Envelope } from './envelope.js';
import type { StoredEvent } from './stores/agent-network-store.js';

const answer: StoredEvent = {
  name: 'dug',
  meta: { runId: 'child', contextId: 'mine', eventId: 'a1', ts: 0, depth: 2 },
  payload: { job: 'x' },
};
const ended = (result?: object, principalId?: string): Envelope => ({
  name: 'm4trix:child.ended',
  meta: { runId: 'r', contextId: 'c', eventId: 'e1', ...(principalId && { principalId }) },
  payload: { runId: 'child', contextId: 'mine', status: 'completed', ...(result && { result }) },
});
const named = { name: 'dug', meta: { eventId: 'a1' } };
const resultIn = (event: Envelope) => (triggerOf(event).payload as { result?: unknown }).result;

it('finds the answer in the conversation of the run that gave it', async () => {
  const readRun = vi.fn(async () => [
    { ...answer, meta: { ...answer.meta, eventId: 'a0' } },
    answer,
  ]);
  const event = ended(named, 'ada');
  await recallAnswer({ readRun }, event);
  expect(readRun).toHaveBeenCalledWith({ namespace: 'principal:ada', contextId: 'mine' }, 'child');
  expect(resultIn(event)).toMatchObject({ name: 'dug', payload: { job: 'x' } });
  // What is stored and streamed says no more than before.
  expect(event.payload).toMatchObject({ result: named });
});

it('leaves an event as it is that names none', async () => {
  const readRun = vi.fn(async () => [answer]);
  const event = ended();
  await recallAnswer({ readRun }, event);
  expect(readRun).not.toHaveBeenCalled();
  expect(resultIn(event)).toBeUndefined();
});

it('leaves an event as it is whose answer is not stored, as it was transient', async () => {
  const event = ended(named);
  await recallAnswer({ readRun: async () => [] }, event);
  expect(resultIn(event)).toEqual(named);
});
