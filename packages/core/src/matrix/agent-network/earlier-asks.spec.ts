import { Deferred, Effect, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { askBehind, countAskers, openAskBehind, type RunAsks } from './asks.js';
import { answersIn, recallAsks } from './earlier-asks.js';
import { readEarlierWork } from './earlier-work.js';
import type { AskFailedError } from './replies.js';
import { cancelRequest, eventRequest, replyNoteOf } from './run-messages.js';
import type { StoredEvent } from './stores/agent-network-store.js';

const ids = { runId: 'r', contextId: 'c' };
const event = (name: string, eventId: string, meta: object = {}, payload: unknown = {}) =>
  ({ name, meta: { ...ids, eventId, ...meta }, payload }) as StoredEvent;
const note = (agentId: string, eventId: string, value: unknown) => ({
  id: JSON.stringify(['handled', agentId, eventId]),
  value,
});
const go = event('go', 'go');
const question = event('question', 'q', {
  agentId: 'asker',
  causationId: 'go',
  correlationId: 'q',
});

const recall = (
  log: readonly StoredEvent[],
  notes: ReadonlyArray<ReturnType<typeof note>> = [],
  sent: Parameters<typeof readEarlierWork>[0]['sent'] = undefined,
) => {
  const asks: RunAsks = new Map();
  recallAsks(asks, readEarlierWork({ epoch: 2, log, notes, ...(sent && { sent }) }));
  return asks;
};

describe('the asks of a process that is gone', () => {
  it('are open while nobody has an answer', () => {
    const plain = event('step', 's', { agentId: 'asker', causationId: 'go' });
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

  it('are answered by what came from outside, until who asks says otherwise', () => {
    const reply = event('reply', 'a', { correlationId: 'q' });
    expect(recall([go, question, reply]).get('q')?.state).toBe('answered');
    // An agent may have begun something for them.
    const step = event('step', 's', { agentId: 'other', correlationId: 'q' });
    expect(recall([go, question, step]).get('q')?.state).toBe('open');
  });

  it('wait for the answer that a process had promised them, and for no other one', () => {
    const reply = { name: 'reply', payload: {}, meta: { correlationId: 'q' } };
    const sent = [
      { id: 'a', body: eventRequest(reply, true) },
      { id: 'b', body: eventRequest(reply, true) },
      { id: 'c', body: eventRequest({ ...reply, meta: {} }, true) },
      { id: 'd', body: cancelRequest('other', 'requested') },
    ];
    const noted = (id: string, isTaken: boolean) => ({ id: replyNoteOf(id), value: { isTaken } });
    const notes = [noted('a', false), noted('b', true), noted('c', true)];
    expect(recall([go, question], notes, sent).get('q')?.promisedTo).toBe('b');
    expect(recall([go, question], [noted('a', false)], sent).get('q')?.promisedTo).toBe(undefined);
    // It is there by now, or nobody will send it any more.
    const stored = event('reply', 'b', { correlationId: 'q' });
    expect(recall([go, question, stored], notes, sent).get('q')?.promisedTo).toBe(undefined);
    expect(recall([go, question], notes).get('q')?.promisedTo).toBe(undefined);
  });

  it('are over when their asker is done, or had given them up', () => {
    expect(recall([go, question], [note('asker', 'go', {})]).get('q')?.state).toBe('answered');
    const gaveUp = [note('asker', 'go', { gaveUp: ['q'] })];
    expect(recall([go, question], gaveUp).get('q')?.state).toBe('given-up');
  });

  it('know in which ask they were made', () => {
    const inner = event('deep', 'd', { agentId: 'replier', causationId: 'q', correlationId: 'd' });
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
