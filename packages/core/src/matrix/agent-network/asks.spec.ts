import { Deferred } from 'effect';
import { expect, it } from 'vitest';
import { type Ask, returnAnswer, takeAnswer } from './asks.js';
import type { Envelope } from './envelope.js';

const answer = (eventId: string): Envelope => ({
  name: 'yes',
  meta: { runId: 'r', contextId: 'c', eventId },
  payload: {},
});

/** One that an event with the name `yes` answers. */
function openAsk(): Ask {
  const ask: Ask = {
    id: '1',
    eventName: 'may-i',
    answers: new Set(['yes']),
    agentId: 'asker',
    trigger: 'e',
    within: undefined,
    failure: Deferred.makeUnsafe(),
    state: 'open',
    isAnswer: ({ name }) => {
      if (name === 'yes') ask.state = 'answered';
      return name === 'yes';
    },
  };
  return ask;
}

it('an ask has one answer, and waits for another one when that is taken back', () => {
  const [first, second] = [openAsk(), openAsk()];
  const asks = new Map([
    ['1', first],
    ['2', second],
  ]);
  expect(['a', 'b', 'c'].map((id) => takeAnswer(asks, answer(id)))).toEqual([true, true, false]);
  returnAnswer(asks, 'b');
  expect([first.state, second.state]).toEqual(['answered', 'open']);
  expect(takeAnswer(asks, answer('c'))).toBe(true);

  // Its asker had enough of waiting meanwhile.
  first.isOver = true;
  returnAnswer(asks, 'a');
  expect(first.state).toBe('given-up');
  expect(takeAnswer(asks, answer('d'))).toBe(false);
});

it('an ask that was promised an answer by a process before takes no other one', () => {
  const ask = openAsk();
  ask.promisedTo = 'a';
  const asks = new Map([['1', ask]]);
  expect(takeAnswer(asks, answer('b'))).toBe(false);
  expect(takeAnswer(asks, answer('a'))).toBe(true);

  // Nobody can read that one any more.
  returnAnswer(asks, 'a');
  expect(takeAnswer(asks, answer('b'))).toBe(true);
});
