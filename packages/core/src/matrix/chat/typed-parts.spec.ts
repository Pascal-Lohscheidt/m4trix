import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { outputOf } from '../loop-agent/typed-answer.js';
import { Tool } from '../tool.js';
import type { ChatToolPart } from './chat-message.js';
import { inputOf } from './typed-parts.js';

const book = Tool.of({ name: 'book', description: 'Books a table' })
  .input(S.Struct({ at: S.DateFromString }))
  .output(S.Struct({ until: S.DateFromString }))
  .define(({ input }) => ({ until: input.at }));
const say = Tool.of({ name: 'say', description: 'Says something' })
  .input(S.Struct({ text: S.String }))
  .output(S.String)
  .define(({ input }) => input.text);

const part = (changes: Partial<ChatToolPart>): ChatToolPart => ({
  type: 'tool-call',
  messageId: 'm1',
  toolCallId: 'a',
  toolName: 'book',
  input: { at: '2027-01-01T00:00:00.000Z' },
  state: 'done',
  output: { until: '2027-01-02T00:00:00.000Z' },
  ...changes,
});

describe('a tool call on a page', () => {
  test('has the input and the output of its tool, as values', () => {
    const input = inputOf(book, part({}));
    const output = outputOf(book, part({}));

    expect(input).toEqual({ at: new Date('2027-01-01') });
    expect(output).toEqual({ until: new Date('2027-01-02') });
    expectTypeOf(input).toEqualTypeOf<{ readonly at: Date } | undefined>();
    expectTypeOf(output).toEqualTypeOf<{ readonly until: Date } | undefined>();
  });

  test('has none of another tool', () => {
    expect(inputOf(say, part({ input: { text: 'Hi' } }))).toBeUndefined();
    expect(outputOf(say, part({ output: 'Hi' }))).toBeUndefined();
  });

  test('has no input that the tool does not take, such as a wrong one of the model', () => {
    expect(inputOf(book, part({ input: '{' }))).toBeUndefined();
    expect(inputOf(book, part({ input: { at: 7 } }))).toBeUndefined();
  });

  test('has no output before it is done, or when what is stored is not one', () => {
    const { output: _, ...running } = part({ state: 'running' });

    expect(outputOf(book, running)).toBeUndefined();
    expect(outputOf(say, part({ toolName: 'say', state: 'failed', output: 'No.' }))).toBe(
      undefined,
    );
    expect(outputOf(book, part({ output: 'from an older version' }))).toBeUndefined();
  });

  test('is told apart from an answer by who gave it', () => {
    const agent = LoopAgent.of('triage', {
      model: { id: 'none', stream: async function* () {} },
      output: S.Struct({ total: S.Number }),
    });
    const answer = outputOf(agent, { output: { total: 3 } });

    expect(answer).toEqual({ total: 3 });
    expectTypeOf(answer).toEqualTypeOf<{ readonly total: number } | undefined>();
  });
});
