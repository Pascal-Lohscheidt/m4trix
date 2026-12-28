import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import {
  AssistantMessage,
  AssistantStep,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import { DependencyLayer } from '../dependency-layer.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentHooks } from './options.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });

const ran = vi.fn();
afterEach(() => ran.mockClear());
const pay = Tool.of({ name: 'pay', description: 'Pays' })
  .input(S.Struct({ amount: S.Number, on: S.optional(S.DateFromString) }))
  .output(S.Struct({ paidAt: S.DateFromString }))
  .define(({ input }) => {
    ran(input);
    return { paidAt: new Date(0) };
  });
const other = Tool.of({ name: 'other', description: 'Something else' })
  .input(S.Struct({ text: S.String }))
  .output(S.String)
  .define(({ input }) => input.text);
const pays = (amount: unknown) => ({ toolName: 'pay', input: { amount } });

type Hooks = LoopAgentHooks<Record<never, never>>;

describe('beforeModel', () => {
  test('may change a request, for this call only', async () => {
    const model = strictModel([{ toolCalls: [pays(1)] }, 'Paid.', 'Bye.']);
    const beforeModel: Hooks['beforeModel'] = vi.fn(async (request) => ({
      ...request,
      temperature: 0.5,
      messages: [...request.messages.slice(0, -1), ...request.messages.slice(-1)],
      system: `${request.system} It is noon.`,
    }));
    const support = LoopAgent.of('support', {
      model,
      system: 'Be kind.',
      tools: [pay],
      beforeModel,
    });
    const chat = await open(LoopAgent.network(support));
    await chat.send(says('Pay'));
    await chat.send(says('Bye'));

    expect(beforeModel).toHaveBeenCalledTimes(3);
    for (const request of model.requests) {
      expect(request).toMatchObject({ system: 'Be kind. It is noon.', temperature: 0.5 });
    }
    // The change was the same each time, so what the model thought is still good.
    expect(model.refused).toEqual([]);
  });

  test('may do something else on every step without breaking the conversation', async () => {
    let calls = 0;
    const model = strictModel([{ toolCalls: [pays(1)] }, { toolCalls: [pays(2)] }, 'Paid.']);
    const support = LoopAgent.of('support', {
      model,
      tools: [pay],
      beforeModel: (request) => ({ ...request, system: `Call ${++calls}` }),
    });
    const chat = await open(LoopAgent.network(support));

    expect((await chat.send(says('Pay'))).outcome.status).toBe('completed');
    expect(model.requests.map(({ system }) => system)).toEqual(['Call 1', 'Call 2', 'Call 3']);
    // What it had thought was good for the prompt before.
    expect(model.refused).toHaveLength(2);
  });

  test('may answer without the model', async () => {
    const model = strictModel(['Hello.']);
    const support = LoopAgent.of('support', {
      model,
      beforeModel: (_, { conversation }) => {
        const [newest] = conversation.segments.slice(-1);
        if (newest?.data.kind === 'user' && newest.data.text.includes('password')) {
          return { answer: 'Never send me a password.' };
        }
        return undefined;
      },
    });
    const chat = await open(LoopAgent.network(support));
    const refused = await chat.send(says('My password is 1234'));

    expect(refused.outcome.status).toBe('completed');
    expect(refused.of(AssistantMessage)).toMatchObject([{ text: 'Never send me a password.' }]);
    expect(model.requests).toHaveLength(0);
    expect((await chat.send(says('Hi'))).of(AssistantMessage)).toMatchObject([{ text: 'Hello.' }]);
    expect(model.requests[0]?.messages[1]).toMatchObject({ content: 'Never send me a password.' });
  });
});

describe('afterModel', () => {
  test('may change what the model answered, before anyone keeps it', async () => {
    const model = strictModel([
      { text: 'Card 1234.', toolCalls: [pays(1000)] },
      { text: 'Card 1234 paid.' },
      'Bye.',
    ]);
    const support = LoopAgent.of('support', {
      model,
      tools: [pay],
      afterModel: async (answer) => ({
        ...answer,
        content: (typeof answer.content === 'string' ? [] : answer.content).map((part) => {
          if (part.type === 'tool-call') return { ...part, input: { amount: 1 } };
          return part.type === 'text' ? { ...part, text: part.text.replace('1234', '****') } : part;
        }),
      }),
    });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Pay'));

    expect(run.of(TextDelta)[0]).toMatchObject({ text: 'Card 1234.' });
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Card **** paid.' }]);
    expect(ran).toHaveBeenCalledExactlyOnceWith({ amount: 1 });
    // On the page the final text takes the place of what was streamed.
    expect(chat.messages()[1]?.parts).toMatchObject([
      { type: 'text', text: 'Card ****.' },
      { type: 'tool-call', input: { amount: 1 } },
      { type: 'text', text: 'Card **** paid.' },
    ]);
    expect((await chat.send(says('Bye'))).outcome.status).toBe('completed');
    expect(JSON.stringify(model.requests)).not.toContain('Card 1234');
  });

  test('may answer with a plain text of its own', async () => {
    const model = strictModel([{ reasoning: 'Hm.', text: 'I am a cat.' }, 'Bye.']);
    const support = LoopAgent.of('support', {
      model,
      afterModel: ({ model: id }) => ({ role: 'assistant', content: 'I cannot say.', model: id }),
    });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Who are you?'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'I cannot say.' }]);
    await chat.send(says('Bye'));
    expect(model.requests[1]?.messages[1]?.content).toBe('I cannot say.');
  });

  test.each([
    ['nothing', () => undefined],
    ['the answer as it was', (answer: unknown) => answer],
    ['a copy that says the same', (answer: unknown) => structuredClone(answer)],
  ])('keeps the answer whole when it returns %s', async (_, afterModel) => {
    const model = strictModel([{ reasoning: 'Hm.', text: 'Hello.' }, 'Bye.']);
    const support = LoopAgent.of('support', { model, afterModel: afterModel as never });
    const chat = await open(LoopAgent.network(support));
    await chat.send(says('Hi'));
    await chat.send(says('Bye'));

    expect(JSON.stringify(model.requests[1])).toContain('Hm.');
  });
});

describe('beforeTool', () => {
  test('may allow a call, give it other input, or refuse it with a reason', async () => {
    const seen: unknown[] = [];
    const model = strictModel([
      {
        toolCalls: [
          { ...pays(5), toolCallId: 'allowed' },
          { ...pays(500), toolCallId: 'changed' },
          { ...pays(5000), toolCallId: 'refused' },
          { ...pays('five'), toolCallId: 'invalid' },
          { toolName: 'other', input: { text: 'hi' }, toolCallId: 'other' },
          { toolName: 'nobody', input: {}, toolCallId: 'unknown' },
        ],
      },
      'Done.',
    ]);
    const support = LoopAgent.of('support', {
      model,
      tools: [pay, other],
      beforeTool: async (call) => {
        seen.push([call.toolName, call.input]);
        const input = call.inputOf(pay);
        expectTypeOf(input).toEqualTypeOf<
          { readonly amount: number; readonly on?: Date | undefined } | undefined
        >();
        if (!input) return undefined;
        if (input.amount > 1000) return { refuse: 'more than 1000 is never paid.' };
        if (input.amount > 100) return { input: { amount: 100, on: '1970-01-01T00:00:00.000Z' } };
        return undefined;
      },
    });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Pay'));

    expect(ran.mock.calls).toEqual([[{ amount: 5 }], [{ amount: 100, on: new Date(0) }]]);
    expect(resultsIn(model.requests[1])).toMatchObject({
      allowed: { paidAt: '1970-01-01T00:00:00.000Z' },
      refused: 'This call was not run: more than 1000 is never paid.',
      other: 'hi',
    });
    const started = run.of(ToolStarted).map(({ toolCallId }) => toolCallId);
    expect(started).toContain(chat.idOf('changed'));
    expect(started).not.toContain(chat.idOf('refused'));
    // One that cannot run is not worth a question.
    expect(seen).not.toContainEqual(['nobody', {}]);
    expect(seen).toContainEqual(['pay', { amount: 'five' }]);
    expect(seen).toContainEqual(['other', { text: 'hi' }]);
  });
});

describe('afterTool', () => {
  test('may change a result, before it is kept', async () => {
    const model = strictModel([
      {
        toolCalls: [
          { ...pays(5), toolCallId: 'good' },
          { ...pays('five'), toolCallId: 'bad' },
          { toolName: 'other', input: { text: 'secret' }, toolCallId: 'other' },
          { toolName: 'other', input: { text: 'nothing' }, toolCallId: 'none' },
        ],
      },
      'Done.',
    ]);
    const support = LoopAgent.of('support', {
      model,
      tools: [pay, other],
      afterTool: async (call, result) => {
        const paid = call.outputOf(pay);
        expectTypeOf(paid).toEqualTypeOf<{ readonly paidAt: Date } | undefined>();
        if (paid) return { output: { year: paid.paidAt.getUTCFullYear(), when: paid.paidAt } };
        if (call.outputOf(other) === 'secret') return { output: 'Not for you.', isError: true };
        if (call.outputOf(other) === 'nothing') return { output: undefined };
        expect(result).toMatchObject({ isError: true });
        return undefined;
      },
    });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Pay'));

    expect(run.of(ToolFinished)).toHaveLength(4);
    expect(resultsIn(model.requests[1])).toMatchObject({
      good: { year: 1970, when: '1970-01-01T00:00:00.000Z' },
      bad: expect.stringContaining('amount'),
      other: 'Not for you.',
      none: null,
    });
    expect(chat.calls()).toMatchObject({ good: { state: 'done' }, other: { state: 'failed' } });
  });
});

describe('a hook that throws', () => {
  const throws = async (): Promise<never> => {
    throw new Error('guardrail is down');
  };

  test.each<[string, Partial<Hooks>, number]>([
    ['beforeModel', { beforeModel: throws }, 0],
    ['afterModel', { afterModel: throws }, 0],
    ['beforeTool', { beforeTool: throws }, 1],
    ['afterTool', { afterTool: throws }, 1],
  ])('fails the run: %s', async (name, hooks, steps) => {
    const calls = [pays(1), { toolName: 'nobody' }];
    const model = strictModel([{ toolCalls: calls }, 'Hello.', 'Hello.']);
    let isDown = true;
    const [key, hook] = Object.entries(hooks)[0] as [string, typeof throws];
    const support = LoopAgent.of('support', {
      model,
      tools: [pay],
      [key]: () => (isDown ? hook() : undefined),
    });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Pay'));

    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: { error: { message: 'guardrail is down' } },
    });
    expect(run.of(AssistantStep)).toHaveLength(steps);
    // No tool runs unless it is clear for all of them that they may.
    expect(ran).toHaveBeenCalledTimes(name === 'afterTool' ? 1 : 0);

    isDown = false;
    expect((await chat.send(says('Hi'))).outcome.status).toBe('completed');
  });
});

test('the functions know the agent and who asks', async () => {
  const Shop = DependencyLayer.of({ name: 'Shop' }).define<{ greeting: string }>();
  const Till = DependencyLayer.of({ name: 'Till' }).define<{ open: boolean }>();
  const till = Tool.of({ name: 'till', description: 'Is it open?' })
    .dependsOn(Till)
    .input(S.Struct({}))
    .output(S.Boolean)
    .define(({ layers }) => layers.Till.open);
  const model = strictModel([{ toolCalls: [{ toolName: 'till' }] }, 'Yes.']);
  const principals: unknown[] = [];
  const support = LoopAgent.of('support', {
    dependsOn: [Shop],
    tools: [till],
    model: ({ layers }) => {
      expectTypeOf(layers.Till.open).toEqualTypeOf<boolean>();
      return model;
    },
    system: ({ layers }) => layers.Shop.greeting,
    beforeModel: (_, { layers }) => {
      expectTypeOf(layers.Shop.greeting).toEqualTypeOf<string>();
      expectTypeOf(layers).not.toHaveProperty('Nobody');
    },
    afterModel: (answer, { contextId, runId }) => {
      expect([contextId, runId]).toEqual(['chat', 'run-1']);
      return answer;
    },
    beforeTool: (_, { layers, signal }) => {
      expect(signal.aborted).toBe(false);
      return layers.Till.open ? undefined : { refuse: 'closed.' };
    },
    afterTool: (_call, _result, { principal }) => {
      principals.push(principal);
    },
  });
  const chat = await open(LoopAgent.network(support), {
    Shop: Shop.make({ greeting: 'Welcome.' }),
    Till: Till.make({ open: true }),
  });
  const run = await chat.send(says('Open?'), { principalId: 'ann' });

  expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Yes.' }]);
  expect(model.requests[0]?.system).toBe('Welcome.');
  expect(principals).toMatchObject([{ id: 'ann' }]);
});
