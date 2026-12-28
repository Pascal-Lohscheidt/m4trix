import { describe, expect, it } from 'vitest';
import { readEarlierWork } from './earlier-work.js';
import { readNotes } from './run-notes.js';
import type { StoredEvent } from './stores/agent-network-store.js';

let ids = 0;
const event = (name: string, meta: object = {}, payload: unknown = {}): StoredEvent => ({
  name,
  meta: { runId: 'r', contextId: 'c', eventId: `e${++ids}`, ts: 0, depth: 0, ...meta },
  payload,
});
const note = (id: readonly unknown[], value: unknown) => ({ id: JSON.stringify(id), value });

describe('readNotes', () => {
  it('finds what each agent has handled, and leaves out what it does not know', () => {
    const notes = [
      note(['handled', 'writer', 'e1'], { took: ['e2'] }),
      note(['handled', 'writer'], {}),
      note(['sung', 'writer', 'e1'], {}),
      { id: 'no json', value: {} },
      { id: '"text"', value: {} },
    ];
    expect(readNotes(notes).handled).toEqual([{ agentId: 'writer', eventId: 'e1', took: ['e2'] }]);
  });
});

describe('readEarlierWork', () => {
  it('says who is done with what: by a note, by taking it, or by an error in the log', () => {
    const work = readEarlierWork({
      epoch: 2,
      log: [
        event('go', { eventId: 'go' }),
        event('m4trix:agent.error', { causationId: 'go' }, { agentId: 'clumsy' }),
      ],
      notes: [note(['handled', 'writer', 'go'], { took: ['more'] })],
    });
    expect(work.attempt).toBe(2);
    expect(work.isHandled('writer', 'go')).toBe(true);
    expect(work.isHandled('writer', 'more')).toBe(true);
    expect(work.isHandled('clumsy', 'go')).toBe(true);
    expect(work.isHandled('editor', 'go')).toBe(false);
    expect(work.isHandled('clumsy', 'more')).toBe(false);
  });

  it('counts the attempts from the process on in which an event was stored', () => {
    const log = [
      event('go', { eventId: 'first' }),
      event('m4trix:run.recovered', {}, { attempt: 2 }),
      event('step', { eventId: 'second' }),
      // The third one was gone before it could say that it was there.
      event('m4trix:run.recovered', {}, { attempt: 4 }),
      event('step', { eventId: 'fourth' }),
    ];
    const { attemptAt } = readEarlierWork({ epoch: 5, log, notes: [] });
    expect(['first', 'second', 'fourth', 'new'].map(attemptAt)).toEqual([5, 4, 2, 1]);
  });

  it('adds up what was used, and counts the events that are not of the runtime', () => {
    const work = readEarlierWork({
      epoch: 2,
      log: [
        event('go'),
        event('step', { agent: 'writer' }),
        event('m4trix:child.started', { agent: 'boss' }),
      ],
      notes: [
        note(['handled', 'writer', 'e1'], { usage: usage(3) }),
        note(['handled', 'editor', 'e2'], { usage: usage(4) }),
      ],
    });
    expect(work.durableEvents).toBe(2);
    expect(work.usage).toMatchObject({ inputTokens: 7, totalTokens: 7 });
    expect([...work.agentIds].sort()).toEqual(['boss', 'editor', 'writer']);
    expect(readEarlierWork({ epoch: 1, log: [], notes: [] }).usage).toBeUndefined();
  });

  const usage = (inputTokens: number) => ({
    inputTokens,
    outputTokens: 0,
    totalTokens: inputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    byModel: {},
  });
});
