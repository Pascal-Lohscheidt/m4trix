import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { AssistantMessage, AssistantStep, ToolStarted, UserMessage } from '../chat/events.js';
import { Tool } from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import { lastMessageOf, resultsIn, strictModel } from './strict-model.spec-helper.js';
import { outputOf } from './typed-answer.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });

const Invoice = S.Struct({ total: S.Number, due: S.DateFromString });
const look = Tool.of({ name: 'look', description: 'Looks something up' })
  .input(S.Struct({}))
  .output(S.String)
  .define(() => 'found');
const gives = (input: unknown, toolCallId?: string) => ({
  toolName: 'm4trix_answer',
  input,
  toolCallId,
});
const good = { total: 5, due: '2026-01-31T00:00:00.000Z' };

const agentWith = (turns: ScriptedTurn[], options: { maxSteps?: number } = {}) => {
  const model = strictModel(turns);
  const system = 'Read invoices.';
  const reader = LoopAgent.of('reader', {
    model,
    system,
    tools: [look],
    output: Invoice,
    ...options,
  });
  return { model, reader };
};
const start = async (turns: ScriptedTurn[], options: { maxSteps?: number } = {}) => {
  const { model, reader } = agentWith(turns, options);
  return { model, reader, chat: await open(LoopAgent.network(reader)) };
};

describe('an agent with an output schema', () => {
  test('answers with a value of it, which nobody sees as a tool call', async () => {
    const { model, reader, chat } = await start([
      { toolCalls: [{ toolName: 'look' }] },
      { text: 'Here it is.', toolCalls: [gives(good)] },
      { toolCalls: [gives({ ...good, total: 6 })] },
    ]);
    const run = await chat.send(says('Read it'));
    const [message] = run.of(AssistantMessage);

    // Stored as JSON, read as what the schema says.
    expect(message).toMatchObject({ text: 'Here it is.', output: good });
    const invoice = message && outputOf(reader, message);
    expect(invoice).toEqual({ total: 5, due: new Date(good.due) });
    expectTypeOf(invoice).toEqualTypeOf<
      { readonly total: number; readonly due: Date } | undefined
    >();
    expect(chat.messages()[1]?.parts.map(({ type }) => type)).toEqual(['tool-call', 'text']);
    expect(Object.values(chat.calls()).map(({ toolName }) => toolName)).toEqual(['look']);
    expect(run.of(ToolStarted)).toHaveLength(1);

    // It is told how to answer, but never made to: newer models refuse that.
    expect(model.requests[0]?.system).toMatch(/^Read invoices\.\n\nGive your final answer by/);
    expect(model.requests[0]?.tools?.map(({ name }) => name)).toEqual(['look', 'm4trix_answer']);
    expect(model.requests.some((request) => 'toolChoice' in request)).toBe(false);

    // And the conversation goes on.
    const next = await chat.send(says('Again'));
    expect(next.of(AssistantMessage)).toMatchObject([{ output: { total: 6 } }]);
    expect(model.refused).toEqual([]);
  });

  test('gets an answer back that does not fit, with what is wrong', async () => {
    const { model, chat } = await start([
      { toolCalls: [gives({ total: 'five', due: good.due }, 'first')] },
      { toolCalls: [{ ...gives(undefined, 'second'), invalidInput: '{"total": 5,' }] },
      { toolCalls: [gives(good)] },
    ] as ScriptedTurn[]);
    const run = await chat.send(says('Read it'));

    expect(run.of(AssistantMessage)).toMatchObject([{ output: good }]);
    const results = resultsIn(model.requests[2]);
    expect(results.first).toMatch(/total/);
    expect(results.second).toBeDefined();
    expect(chat.calls()).toEqual({});
  });

  test('is asked once more when it wrote text instead', async () => {
    const { model, chat } = await start(['It is 5 euros.', { toolCalls: [gives(good)] }]);
    const run = await chat.send(says('Read it'));

    expect(run.of(AssistantStep)).toHaveLength(1);
    expect(run.of(AssistantMessage)).toMatchObject([{ output: good }]);
    expect(model.requests[1]?.messages.slice(-2)).toMatchObject([
      { role: 'assistant' },
      { role: 'user', content: 'Now give your final answer by calling the tool m4trix_answer.' },
    ]);
    // That is between the agent and the model.
    expect(chat.messages().map(({ role }) => role)).toEqual(['user', 'assistant']);
  });

  test('has to wait with the answer until its other calls are done', async () => {
    const { model, chat } = await start([
      { toolCalls: [{ toolName: 'look', toolCallId: 'look' }, gives(good, 'early')] },
      { toolCalls: [gives({ ...good, total: 7 })] },
    ]);
    const run = await chat.send(says('Read it'));

    expect(run.of(AssistantMessage)).toMatchObject([{ output: { total: 7 } }]);
    expect(resultsIn(model.requests[1])).toEqual({
      look: 'found',
      early: expect.stringMatching(/not run.*alone/),
    });
  });

  test.each<[string, ScriptedTurn, RegExp]>([
    ['text', 'Five euros.', /wrote text/],
    ['values that do not fit', { toolCalls: [gives({ total: 'five' })] }, /total/],
  ])('fails the run after three answers with %s, not before', async (_, turn, problem) => {
    const { model, chat } = await start([turn, turn, turn, turn, { toolCalls: [gives(good)] }]);
    const run = await chat.send(says('Read it'));

    expect(model.requests).toHaveLength(3);
    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: { error: { name: 'LoopAgentOutputError', message: expect.stringMatching(problem) } },
    });
    expect(run.of(AssistantMessage)).toEqual([]);

    // Three more tries in the next turn.
    const next = await chat.send(says('Please'));
    expect(next.of(AssistantMessage)).toMatchObject([{ output: good }]);
  });

  test('is told to answer before the last call of a turn, with the same tools', async () => {
    const looks = { toolCalls: [{ toolName: 'look' }] };
    const { model, chat } = await start([looks, looks, { toolCalls: [gives(good)] }], {
      maxSteps: 3,
    });
    const run = await chat.send(says('Read it'));

    expect(run.of(AssistantMessage)).toMatchObject([{ output: good }]);
    expect(lastMessageOf(model.requests[1])).toMatchObject({ role: 'tool' });
    expect(lastMessageOf(model.requests[2])).toEqual({
      role: 'user',
      content: 'Now give your final answer by calling the tool m4trix_answer.',
    });
    expect(model.requests[2]?.tools).toEqual(model.requests[0]?.tools);
    expect(model.requests[2]).not.toHaveProperty('toolChoice');
    expect(model.refused).toEqual([]);
  });

  test.each<[string, ScriptedTurn, string]>([
    ['calls another tool in the last step', { toolCalls: [{ toolName: 'look' }] }, 'max-steps'],
    ['gives a wrong answer in the last step', { toolCalls: [gives({})] }, 'max-steps'],
    ['writes text in the last step', 'Five.', 'max-steps'],
  ])('has no output when the model %s', async (_, turn, stopped) => {
    const { reader, chat } = await start([turn, 'Bye.'], { maxSteps: 1 });
    const run = await chat.send(says('Read it'));
    const [message] = run.of(AssistantMessage);

    expect(message).toMatchObject({ stopped });
    expect(message && outputOf(reader, message)).toBeUndefined();
    expect((await chat.send(says('Bye'))).outcome.status).toBe('completed');
  });

  test('has no output when the answer was cut off', async () => {
    const { chat } = await start([{ text: 'It is', finishReason: 'length' }]);
    const run = await chat.send(says('Read it'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'It is', stopped: 'length' }]);
    expect(run.of(AssistantMessage)[0]).not.toHaveProperty('output');
  });

  test('is asked again for a value that was cut off, although it looks whole', async () => {
    const half = { toolCalls: [gives({ ...good, total: 1 }, 'half')], finishReason: 'length' };
    const { model, chat } = await start([half as ScriptedTurn, { toolCalls: [gives(good)] }]);
    const run = await chat.send(says('Read it'));

    expect(run.of(AssistantMessage)).toMatchObject([{ output: good }]);
    expect(resultsIn(model.requests[1]).half).toMatch(/not run.*limit of output tokens/);
  });

  test('has no output when the model declined, whatever it had written', async () => {
    const turn = { toolCalls: [gives(good)], finishReason: 'content-filter' };
    const { chat } = await start([turn as ScriptedTurn]);
    const run = await chat.send(says('Read it'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: '', stopped: 'content-filter' }]);
    expect(run.of(AssistantMessage)[0]).not.toHaveProperty('output');
  });
});

describe('outputOf', () => {
  test('is nothing for an agent that answers with text', () => {
    const agent = LoopAgent.of('support', { model: strictModel([]) });
    const output = outputOf(agent, { output: { total: 1 } });

    expect(output).toBeUndefined();
    expectTypeOf(output).toEqualTypeOf<undefined>();
  });

  test('throws for a stored answer that the schema does not take any more', () => {
    const { reader } = agentWith([]);

    expect(() => outputOf(reader, { output: { sum: 5 } })).toThrow(/total/);
  });
});

test.each<[string, S.Constraint]>([
  ['a text', S.String],
  ['a list', S.Array(S.String)],
])('refuses an output schema that is %s', (_, output) => {
  const model = strictModel([]);

  expect(() => LoopAgent.of('reader', { model, output })).toThrow(ToolDefinitionError);
  expect(() => LoopAgent.of('reader', { model, output })).toThrow(
    /LoopAgent "reader": output must be the schema of an object/,
  );
});
