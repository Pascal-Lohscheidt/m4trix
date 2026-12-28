import { Deferred } from 'effect';
import { expect, it } from 'vitest';
import { type Ask, returnAnswer, takeAnswer } from './asks.js';
import type { Envelope } from './envelope.js';

const answer = (): Envelope => ({
  name: 'yes',
  meta: { runId: 'r', contextId: 'c' },
  payload: {},
});

/** One that an event with the name `yes` answers. */
function openAsk(): Ask {
  const ask: Ask = {
    id: 'question',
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
  const [one, two] = [answer(), answer()];
  expect([takeAnswer(asks, one), takeAnswer(asks, two), takeAnswer(asks, answer())]).toEqual([
    true,
    true,
    false,
  ]);
  returnAnswer(asks, two);
  expect([first.state, second.state]).toEqual(['answered', 'open']);
  expect(takeAnswer(asks, answer())).toBe(true);

  // Its asker had enough of waiting meanwhile.
  first.isOver = true;
  returnAnswer(asks, one);
  expect(first.state).toBe('given-up');
  expect(takeAnswer(asks, answer())).toBe(false);
});
