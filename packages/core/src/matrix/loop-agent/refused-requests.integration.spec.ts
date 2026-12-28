/**
 * A provider that refuses a conversation refuses it every time, and with it the chat is lost. Here
 * is what they refuse although they took it before, and that the chat goes on.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type ScriptedTurn, scriptedModel } from '../../testing/scripted-model.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { AssistantMessage, UserMessage } from '../chat/events.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentHooks } from './options.js';
import { strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const refusal = (message: string, more: object = { status: 400 }) =>
  Object.assign(new Error(message), more);

/** A model that throws what `errorFor` has for a request, and answers the others. */
const modelWith = (
  errorFor: (request: ModelRequest) => Error | undefined,
  answer: ScriptedTurn = 'Fine.',
) => {
  const requests: ModelRequest[] = [];
  const refused: ModelRequest[] = [];
  const model: ChatModel = {
    id: 'scripted',
    async *stream(request, options) {
      const error = errorFor(request);
      (error ? refused : requests).push(request);
      if (error) throw error;
      yield* scriptedModel([answer]).stream(request, options);
    },
  };
  return { model, requests, refused };
};
const chatWith = (model: ChatModel, hooks: LoopAgentHooks = {}) =>
  open(LoopAgent.network(LoopAgent.of('support', { model, ...hooks })));

describe('what the model thought', () => {
  test('is left out for good once it is of no use, such as after a deploy', async () => {
    const store = createInMemoryNetworkStore();
    const model = strictModel(['One.', 'Two.', 'Three.', 'Four.']);
    const deploy = (system: string) =>
      open(LoopAgent.network(LoopAgent.of('support', { model, system }), { store }));

    await (await deploy('Be kind.')).send(says('Hi'));
    const chat = await deploy('Be kind and brief.');
    const answers = [];
    for (const text of ['And?', 'And now?', 'Bye']) {
      answers.push(...(await chat.send(says(text))).of(AssistantMessage));
    }

    // Told once. The answers since then were thought after exactly what the model still gets.
    expect(model.refused).toEqual([expect.stringMatching(/bound to a different conversation/)]);
    expect(answers).toMatchObject([
      { text: 'Two.', leftOut: 'reasoning' },
      { text: 'Three.' },
      { text: 'Four.' },
    ]);
    expect(answers[1]).not.toHaveProperty('leftOut');
    expect(JSON.stringify(model.requests[3]?.messages).split('"type":"reasoning"')).toHaveLength(3);
  });

  test('stays for a model that wants it back with the results of its tools', async () => {
    const looks = { toolCalls: [{ toolName: 'look' }] };
    const model = strictModel([looks, looks, 'Done.'], 'needs');
    let calls = 0;
    const chat = await chatWith(model, {
      beforeModel: (request) => ({ ...request, system: `Call ${++calls}` }),
    });

    expect((await chat.send(says('Go'))).of(AssistantMessage)).toMatchObject([{ text: 'Done.' }]);
    expect(model.refused).toEqual([]);
  });

  test('is not asked for by ids that OpenAI has forgotten', async () => {
    const known = new Set<string>();
    const answered: ModelRequest[] = [];
    const model: ChatModel = {
      id: 'gpt',
      async *stream(request) {
        const ids = JSON.stringify(request.messages).match(/(?<="itemId":")\w+/g) ?? [];
        const lost = ids.find((id) => !known.has(id));
        if (lost) throw refusal(`Item with id '${lost}' not found.`, { status: 404 });
        answered.push(request);
        const itemId = `msg_${answered.length}`;
        known.add(itemId);
        yield { type: 'text-delta', text: 'Fine.', providerData: { openai: { itemId } } };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const chat = await chatWith(model);
    await chat.send(says('Hi'));
    // It stores them for 30 days.
    known.clear();

    for (const text of ['I am back', 'Hello?', 'Bye']) {
      expect((await chat.send(says(text))).of(AssistantMessage)).toMatchObject([{ text: 'Fine.' }]);
    }
    expect(JSON.stringify(answered[1]?.messages)).not.toContain('itemId');
    expect(JSON.stringify(answered[3]?.messages)).toMatch(/msg_2.*msg_3/);
  });
});

describe('files', () => {
  const photo = (n: number) =>
    UserMessage.make({
      text: `What about ${n}?`,
      files: [{ data: 'aGk=', mediaType: 'image/jpeg', filename: `${n}.jpg` }],
    });
  const filesIn = ({ messages }: ModelRequest) =>
    JSON.stringify(messages).split('"type":"file"').length - 1;

  test('of earlier messages are left out once there are more than the provider takes', async () => {
    const { model, requests, refused } = modelWith((request) =>
      filesIn(request) > 3 ? refusal('Too many images') : undefined,
    );
    const chat = await chatWith(model);
    const answers = [];
    for (let n = 1; n <= 6; n++) {
      answers.push(...(await chat.send(photo(n))).of(AssistantMessage));
    }

    expect(refused).toHaveLength(1);
    expect(requests.map(filesIn)).toEqual([1, 2, 3, 1, 2, 3]);
    expect(answers.map(({ leftOut }) => leftOut)).toEqual([
      undefined,
      undefined,
      undefined,
      'files',
      undefined,
      undefined,
    ]);
    expect(JSON.stringify(requests[5]?.messages[0])).toContain('The file \\"1.jpg\\" was left out');
    // The page still has them all.
    expect(JSON.stringify(chat.messages()).split('"type":"file"')).toHaveLength(7);
  });

  test('stay for a turn that is under way when another one has to do without them', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: ModelRequest[] = [];
    const model: ChatModel = {
      id: 'scripted',
      async *stream(request, options) {
        if (filesIn(request) > 2) throw refusal('Too many images');
        requests.push(request);
        const isSecond = JSON.stringify(request.messages).endsWith('2.jpg"}]}]');
        const turn = isSecond ? { toolCalls: [{ toolName: 'look' }], waitFor: released } : 'Fine.';
        yield* scriptedModel([turn]).stream(request, options);
      },
    };
    const chat = await open(
      LoopAgent.network(LoopAgent.of('support', { model }), { whenBusy: 'parallel' }),
    );
    await chat.send(photo(1));
    const second = chat.start(photo(2));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await chat.send(photo(3));
    release();
    await second.ended;
    await chat.send(says('And?'));

    expect(requests.map(filesIn)).toEqual([1, 2, 1, 2, 1]);
  });

  test('that cannot be left out fail the run, not the ones after it', async () => {
    const { model } = modelWith((request) =>
      filesIn(request) > 0 ? refusal('No images') : undefined,
    );
    const chat = await chatWith(model);

    expect((await chat.send(photo(1))).outcome).toMatchObject({
      status: 'failed',
      payload: { error: { message: 'No images' } },
    });
    expect((await chat.send(says('Then without'))).outcome.status).toBe('completed');
    expect((await chat.send(says('Bye'))).outcome.status).toBe('completed');
  });
});

describe('what the model declines to answer', () => {
  const bad = says('Something bad');

  test.each<[string, ChatModel & { requests: ReadonlyArray<ModelRequest> }]>([
    [
      'the model itself',
      scriptedModel(['Fine.', { text: 'I', finishReason: 'content-filter' }, 'Sunny.', 'Bye.']),
    ],
    [
      'a filter in front of it',
      (() => {
        const { model, requests } = modelWith(({ messages }) =>
          JSON.stringify(messages).includes('Something bad')
            ? refusal('filtered', { statusCode: 400, data: { error: { code: 'content_filter' } } })
            : undefined,
        );
        return { ...model, requests };
      })(),
    ],
  ])('goes, so that the next message is answered: %s', async (_, model) => {
    const chat = await chatWith(model);
    await chat.send(says('Hello'));
    const run = await chat.send(bad);
    expect(run.outcome.status).toBe('completed');
    expect(run.of(AssistantMessage)).toMatchObject([{ stopped: 'content-filter' }]);

    const next = await chat.send(says('What is the weather?'));
    expect(next.of(AssistantMessage)[0]).not.toHaveProperty('stopped');
    const request = JSON.stringify(model.requests[model.requests.length - 1]);
    expect(request).toContain('Hello');
    expect(request).toContain('the model declined to answer');
    expect(request).not.toContain('Something bad');
    // The user still sees what they wrote.
    expect(chat.messages()[2]).toMatchObject({ role: 'user', parts: [{ text: 'Something bad' }] });
    expect(chat.messages()[3]).toMatchObject({ status: 'done', stopped: 'content-filter' });
  });
});

test('a mistake in the request fails the run with what the provider said first', async () => {
  let isFixed = false;
  let times = 0;
  const { model, requests, refused } = modelWith(
    () => (isFixed ? undefined : refusal(`max_tokens is too large (${++times})`)),
    { reasoning: 'Hm.', text: 'Fine.' },
  );
  const chat = await chatWith(model);
  const photo = { data: 'aGk=', mediaType: 'image/jpeg' };
  isFixed = true;
  await chat.send(UserMessage.make({ text: 'Look', files: [photo] }));
  isFixed = false;

  expect((await chat.send(says('And?'))).outcome).toMatchObject({
    status: 'failed',
    payload: { error: { message: 'max_tokens is too large (1)' } },
  });
  // Once as it is, once without the thoughts, once without the picture too.
  expect(refused).toHaveLength(3);

  // It was not about them, so they are there again.
  isFixed = true;
  await chat.send(says('And now?'));
  expect(JSON.stringify(requests[1])).toMatch(/"type":"file".*Hm\./);
});
