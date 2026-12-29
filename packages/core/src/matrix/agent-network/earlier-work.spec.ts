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

  it('has what each agent was told in the order in which it was', () => {
    const notes = [1, 0].map((n) => note(['told', 'writer', 'e1', n], { timedOut: [`q${n}`] }));
    const work = readEarlierWork({ epoch: 2, log: [], notes });
    const told = [{ timedOut: ['q0'] }, { timedOut: ['q1'] }];
    expect(work.toldTo('writer', 'e1')).toEqual({ notes: told, held: new Map() });
    expect(work.toldTo('writer', 'e2')).toBeUndefined();
    // Of a process with an older version, which has noted nothing of that.
    const old = readEarlierWork({
      epoch: 2,
      log: [],
      notes: [note(['begun', 'writer', 'e1'], {})],
    });
    expect(old.toldTo('writer', 'e1')).toBeUndefined();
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
    // What has no id is no event that somebody handles.
    log.push(event('nameless', { eventId: undefined }));
    const { attemptAt } = readEarlierWork({ epoch: 5, log, notes: [] });
    expect(['first', 'second', 'fourth', 'new'].map(attemptAt)).toEqual([5, 4, 2, 1]);
  });

  it('adds up what was used, and counts the events that are not of the runtime', () => {
    const work = readEarlierWork({
      epoch: 2,
      log: [
        event('go'),
        event('step', { agentId: 'writer' }),
        event('m4trix:child.started', { agentId: 'boss' }),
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

  it('goes on from what was noted last of an agent that was at work when the run was handed over', () => {
    const spent = (...by: ReadonlyArray<readonly [agentId: string, tokens: number]>) => ({
      by: by.map(([agentId, tokens]) => ({ agentId, eventId: 'e1', usage: usage(tokens) })),
    });
    const notes = [
      note(['spent', 1], spent(['writer', 3], ['editor', 10], ['reader', 100])),
      note(['spent', 10], spent(['writer', 7])),
      note(['spent', 2], spent(['writer', 5])),
      // Each note has all that was reported until then.
      note(['handled', 'editor', 'e1'], { usage: usage(20) }),
      // Of an older version, which does not know what was noted before.
      note(['handled', 'reader', 'e1'], { usage: usage(50) }),
      note(['handled', 'writer', 'e2'], { usage: usage(1000) }),
    ];
    const work = readEarlierWork({ epoch: 11, log: [], notes });
    expect(work.usage).toMatchObject({ inputTokens: 1127, totalTokens: 1127 });
    expect(work.spentOn('writer', 'e1')?.usage.totalTokens).toBe(7);
    expect(work.spentOn('singer', 'e1')).toBeUndefined();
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

  const report = event('m4trix:child.ended', {}, { detached: true });
  it.each<[boolean, string, readonly StoredEvent[]]>([
    [true, 'its report, and what comes of that', [report, event('rang', { agentId: 'bell' })]],
    [
      true,
      'two reports, and what the runtime says',
      [report, event('m4trix:run.recovered'), report],
    ],
    [false, 'a report, and an event from outside', [report, event('go')]],
    [false, 'an event from outside, and a report', [event('go'), report]],
    [
      false,
      'what an agent began it with, and a report',
      [event('go', { agentId: 'boss' }), report],
    ],
    [false, 'nothing in it', []],
  ])('says whether a run is only for reports (%s): one with %s', (isForReports, _, log) => {
    expect(readEarlierWork({ epoch: 2, log, notes: [] }).isForReports).toBe(isForReports);
  });
});
