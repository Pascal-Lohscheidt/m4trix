import { Deferred, Effect, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { askBehind, countAskers, openAskBehind, type RunAsks } from './asks.js';
import { answersIn, recallAsks } from './earlier-asks.js';
import { readEarlierWork } from './earlier-work.js';
import type { AskFailedError } from './replies.js';
import type { StoredEvent } from './stores/agent-network-store.js';

const ids = { runId: 'r', contextId: 'c' };
const event = (name: string, eventId: string, meta: object = {}, payload: unknown = {}) =>
  ({ name, meta: { ...ids, eventId, ...meta }, payload }) as StoredEvent;
const note = (agentId: string, eventId: string, value: unknown) => ({
  id: JSON.stringify(['handled', agentId, eventId]),
  value,
});
const go = event('go', 'go');
const question = event('question', 'q', { agent: 'asker', causationId: 'go', correlationId: 'q' });

const recall = (
  log: readonly StoredEvent[],
  notes: ReadonlyArray<ReturnType<typeof note>> = [],
) => {
  const asks: RunAsks = new Map();
  recallAsks(asks, readEarlierWork({ epoch: 2, log, notes }));
  return asks;
};

describe('the asks of a process that is gone', () => {
  it('are open while nobody has an answer', () => {
    const plain = event('step', 's', { agent: 'asker', causationId: 'go' });
    const asks = recall([go, question, plain]);
    expect([...asks.keys()]).toEqual(['q']);
    const ask = asks.get('q');
    expect(ask).toMatchObject({
      state: 'open',
      eventName: 'question',
      agentId: 'asker',
      trigger: 'go',
    });
    expect(openAskBehind(asks, event('x', 'x', { correlationId: 'q' }), 'asker')).toBe(ask);
    // Whether an agent has to answer it, only the asker can say.
    expect(countAskers(asks, () => true)).toBe(1);
    expect(countAskers(asks, (name) => name !== '')).toBe(0);
  });

  it('have their answer from the first event with their correlation', () => {
    const ask = recall([go, question]).get('q');
    expect(ask?.isAnswer?.(question)).toBe(false);
    expect(ask?.isAnswer?.(event('reply', 'other', { correlationId: 'p' }))).toBe(false);
    expect(ask?.state).toBe('open');
    expect(ask?.isAnswer?.(event('reply', 'a', { correlationId: 'q' }))).toBe(true);
    expect(ask?.state).toBe('answered');
  });

  it('are over when their asker is done, or had given them up', () => {
    expect(recall([go, question], [note('asker', 'go', {})]).get('q')?.state).toBe('answered');
    const gaveUp = [note('asker', 'go', { gaveUp: ['q'] })];
    expect(recall([go, question], gaveUp).get('q')?.state).toBe('given-up');
  });

  it('know in which ask they were made', () => {
    const inner = event('deep', 'd', { agent: 'replier', causationId: 'q', correlationId: 'd' });
    const asks = recall([go, question, inner], [note('replier', 'q', {})]);
    expect(asks.get('d')?.within).toBe('q');
    expect(askBehind(asks, event('x', 'x', { correlationId: 'd' }))?.id).toBe('q');
  });

  it.each([
    [
      'the log',
      [
        event(
          'm4trix:agent.error',
          'e',
          { correlationId: 'q', causationId: 'q' },
          { agentId: 'replier', trigger: 'question', error: { name: 'Odd', message: 'no' } },
        ),
      ],
      [],
    ],
    ['a note', [], [note('replier', 'q', { ask: 'q', error: { name: 'Odd', message: 'no' } })]],
  ])('have failed when %s says so, with the same error', async (_, more, notes) => {
    const ask = recall([go, question, ...more], notes).get('q');
    expect(ask?.state).toBe('given-up');
    const error = await Effect.runPromise(
      Effect.flip(Deferred.await(ask?.failure ?? Deferred.makeUnsafe<never, AskFailedError>())),
    );
    expect(error).toMatchObject({
      name: 'AskFailedError',
      message: 'Agent "replier" failed on "question": no',
      cause: { name: 'Odd', message: 'no' },
    });
  });

  it('do not mind errors and notes that are about something else', () => {
    const error = event('m4trix:agent.error', 'e', { causationId: 'go' }, { agentId: 'x' });
    const notes = [
      note('x', 'go', { error: { name: 'E', message: '' } }),
      // Its event was never stored.
      note('replier', 'lost', { ask: 'p', error: { name: 'E', message: '' } }),
    ];
    expect(recall([go, question, error], notes).get('q')?.state).toBe('open');
  });
});

describe('answersIn', () => {
  const reply = (id: string, correlationId: string | undefined, payload: unknown = { n: 1 }) =>
    event('reply', id, correlationId === undefined ? {} : { correlationId }, payload);
  const payloads = {
    readStored: ({ payload }: { payload: unknown }) =>
      (payload as { n: unknown }).n === 'bad' ? Result.fail('no number') : Result.succeed(payload),
    whereUnreadable: () => ' (at n)',
  };
  const find = (events: readonly StoredEvent[], isAny = false) =>
    answersIn(events, { request: question, names: new Set(['reply']), isAny, payloads });

  it('has what came after the request with its correlation', () => {
    const log = [
      reply('early', 'q'),
      question,
      reply('other', 'p'),
      event('note', 'n', { correlationId: 'q' }),
      reply('a', 'q'),
      reply('b', 'q'),
    ];
    expect(find(log).map(({ meta }) => meta.eventId)).toEqual(['a', 'b']);
    expect(find(log, true).map(({ meta }) => meta.eventId)).toEqual(['other', 'a', 'b']);
  });

  it('throws for one that nobody can read any more', () => {
    expect(() => find([question, reply('a', 'q', { n: 'bad' })])).toThrow(
      'ask: the stored answer "reply" (a) to "question" does not decode with the event\'s schema ' +
        'any more (at n). Change schemas so that stored events still do',
    );
  });
});
