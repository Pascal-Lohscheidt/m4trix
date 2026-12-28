// #region test
import { withRetry } from '@m4trix/core/matrix';
import { scriptedModel } from '@m4trix/core/testing';
import { expect, test } from 'vitest';
import { assistant, Llm, Question } from './agent';

test('starts over when the model breaks off', async () => {
  const model = scriptedModel([
    { text: 'The Eb', error: Object.assign(new Error('Overloaded'), { status: 529 }) },
    { text: ['The Ebro ', 'is one.'] },
  ]);
  const emitted: unknown[] = [];

  await assistant.invoke({
    triggerEvent: Question.makeBound(
      { runId: 'run-1', contextId: 'ctx-1' },
      { text: 'Name a river in Spain.' },
    ),
    layers: { Llm: Llm.make({ config: {}, model: withRetry(model, { delay: 0 }) }) },
    emit: (event) => emitted.push(event),
  });

  expect(emitted).toEqual([
    { name: 'answer-delta', payload: { attempt: 1, text: 'The Eb' } },
    { name: 'answer-delta', payload: { attempt: 2, text: 'The Ebro ' } },
    { name: 'answer-delta', payload: { attempt: 2, text: 'is one.' } },
    { name: 'answer', payload: { text: 'The Ebro is one.' } },
  ]);
  expect(model.requests[1]?.messages).toEqual([
    { role: 'user', content: 'Name a river in Spain.' },
  ]);
});
// #endregion test
