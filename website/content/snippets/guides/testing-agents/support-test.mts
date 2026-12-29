// #region setup
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  RunEndedError,
  TextDelta,
  UserMessage,
} from '@m4trix/core';
import { type ModelScript, scriptedModel } from '@m4trix/core/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { createNetwork, Models, Shop } from './support';

let stop = async () => {};
afterEach(() => stop());

async function setup(
  script: { main: ModelScript; small?: ModelScript },
  options?: { maxTokens?: number },
) {
  const main = scriptedModel(script.main);
  const small = scriptedModel(script.small ?? []);
  const find = vi.fn(async (_id: string) => ({ status: 'shipped' }));
  const payBack = vi.fn(async (_id: string) => 'done');
  const app = await createNetwork(options).start({
    layers: { Models: Models.make({ main, small }), Shop: Shop.make({ find, payBack }) },
  });
  stop = () => app.stop();

  const chat = { contextId: 'chat-1' };
  const say = (text: string) =>
    app.run(UserMessage.make({ text }), { until: AssistantMessage, ...chat });
  return { app, chat, say, main, small, find, payBack };
}
// #endregion setup

// #region tool-loop
test('looks the order up, then answers', async () => {
  const { say, main, find } = await setup({
    main: [{ toolCalls: [{ toolName: 'find_order', input: { id: '7' } }] }, 'It has shipped.'],
  });

  const { text } = await say('Where is order 7?');

  expect(text).toBe('It has shipped.');
  expect(find).toHaveBeenCalledWith('7');
  expect(main.requests).toHaveLength(2);
  expect(main.requests[1]?.messages.at(-1)).toMatchObject({
    role: 'tool',
    content: [{ toolName: 'find_order', output: { status: 'shipped' } }],
  });
});
// #endregion tool-loop

// #region tool-error
test('tells the model when a tool fails', async () => {
  const { say, main, find } = await setup({
    main: [{ toolCalls: [{ toolName: 'find_order', input: { id: '7' } }] }, 'Try again later.'],
  });
  find.mockRejectedValue(new Error('No database'));

  expect((await say('Where is order 7?')).text).toBe('Try again later.');
  expect(main.requests[1]?.messages.at(-1)).toMatchObject({
    content: [{ isError: true, output: 'No database' }],
  });
});
// #endregion tool-error

// #region overloaded
test('asks again when the provider is overloaded', async () => {
  const overloaded = Object.assign(new Error('Overloaded'), {
    status: 529,
    headers: { 'retry-after': '0' }, // do not wait
  });
  const { say, main } = await setup({
    main: [{ text: 'It has sh', error: overloaded }, 'It has shipped.'],
  });

  expect((await say('Where is order 7?')).text).toBe('It has shipped.');
  expect(main.requests).toHaveLength(2);
});
// #endregion overloaded

// #region approval
test('pays back once, and only when someone says yes', async () => {
  const { app, chat, payBack } = await setup({
    main: [{ toolCalls: [{ toolName: 'refund', input: { id: '7' } }] }, 'You get it back.'],
  });

  const { calls } = await app.run(UserMessage.make({ text: 'Refund order 7' }), {
    until: ApprovalRequested,
    ...chat,
  });
  expect(payBack).not.toHaveBeenCalled();

  const [{ toolCallId } = { toolCallId: '' }] = calls;
  const { text } = await app.run(ApprovalDecided.make({ toolCallId, approved: true }), {
    until: AssistantMessage,
    ...chat,
  });
  expect(text).toBe('You get it back.');
  expect(payBack).toHaveBeenCalledTimes(1);
});
// #endregion approval

// #region circles
test('a model that goes round in circles has to answer in the end', async () => {
  const { say, main } = await setup({
    main: ({ toolChoice }) =>
      toolChoice === 'none'
        ? 'I cannot find it.'
        : { toolCalls: [{ toolName: 'find_order', input: { id: '7' } }] },
  });

  const answer = await say('Where is order 7?');

  expect(answer).toMatchObject({ text: 'I cannot find it.', stopped: 'max-steps' });
  expect(main.requests).toHaveLength(5); // maxSteps
});
// #endregion circles

// #region budget
test('a run that costs too much ends', async () => {
  const { say, main } = await setup(
    {
      main: [
        {
          toolCalls: [{ toolName: 'find_order', input: { id: '7' } }],
          usage: { inputTokens: 900, outputTokens: 200 },
        },
        'Nobody pays for this.',
      ],
    },
    { maxTokens: 1000 },
  );

  const answer = say('Where is order 7?');

  await expect(answer).rejects.toBeInstanceOf(RunEndedError);
  await expect(answer).rejects.toMatchObject({
    outcome: { status: 'failed', payload: { error: { kind: 'limit-exceeded' } } },
  });
  expect(main.requests).toHaveLength(1);
});
// #endregion budget

// #region summary
test('a long chat goes on with a summary', async () => {
  const { say, main, small } = await setup({
    main: [
      { text: 'Hello Ann.', usage: { inputTokens: 50_000, outputTokens: 10 } },
      { text: 'It has shipped.', usage: { inputTokens: 99_990, outputTokens: 10 } },
      'Your name is Ann.',
    ],
    small: ['The user is called Ann.'],
  });

  await say('Hi, I am Ann');
  await say('Where is order 7?');
  await say('What is my name?');

  expect(small.requests).toHaveLength(1);
  expect(JSON.stringify(main.requests[2]?.messages)).toContain('The user is called Ann.');
});
// #endregion summary

// #region sub-agent
test('gives the research to the small model', async () => {
  const { say, main, small } = await setup({
    main: [
      { toolCalls: [{ toolName: 'research', input: { task: 'Why is order 7 late?' } }] },
      'A strike holds it up.',
    ],
    small: [
      { toolCalls: [{ toolName: 'find_order', input: { id: '7' } }] },
      'There is a strike at the port.',
    ],
  });

  expect((await say('Why does it take so long?')).text).toBe('A strike holds it up.');
  expect(small.requests[0]?.messages).toMatchObject([{ content: 'Why is order 7 late?' }]);
  expect(main.requests[1]?.messages.at(-1)).toMatchObject({
    content: [{ toolName: 'research', output: 'There is a strike at the port.' }],
  });
});
// #endregion sub-agent

// #region stop
test('keeps what was said when the user stops it', async () => {
  const { app, chat, say, main } = await setup({
    main: [{ text: 'First, open the', waitFor: new Promise(() => {}) }, 'The box, I meant.'],
  });

  const run = await app.start(UserMessage.make({ text: 'How do I send it back?' }), chat);
  for await (const _ of run.events([TextDelta])) break; // the model is speaking
  await run.cancel();

  expect((await run.outcome()).status).toBe('cancelled');
  expect((await say('Open what?')).text).toBe('The box, I meant.');
  expect(JSON.stringify(main.requests[1]?.messages)).toContain('First, open the');
});
// #endregion stop

// #region close
test('closes the shop when the app stops', async () => {
  const shop = { find: async () => ({ status: 'shipped' }), payBack: async () => 'done' };
  const close = vi.fn();
  const layers = {
    Models: Models.make({ main: scriptedModel([]), small: scriptedModel([]) }),
    Shop: Shop.make(shop, { close }),
  };

  const app = await createNetwork().start({ layers });
  expect(close).not.toHaveBeenCalled();
  await app.stop();

  expect(close).toHaveBeenCalledTimes(1);
});
// #endregion close
