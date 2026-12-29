import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { createEventHistory } from '../agent-network/history.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { applyChatEvent } from '../chat/apply-chat-event.js';
import type { ChatMessage } from '../chat/chat-message.js';
import { ApprovalDecided, AssistantMessage, TextDelta, UserMessage } from '../chat/events.js';
import { DependencyLayer } from '../dependency-layer.js';
import { FetchEndpoint, registerSSEStream } from '../io/index.js';
import { Tool } from '../tool.js';
import type { ToolSource } from '../tool-source.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const Database = DependencyLayer.of({ name: 'Database' }).define<{
  find(id: string): string;
}>();
const Clock = DependencyLayer.of({ name: 'Clock' }).define<{ now: number }>();
const find = Tool.of({ name: 'find', description: 'Finds an order' })
  .dependsOn(Database)
  .input(S.Struct({ id: S.String }))
  .output(S.String)
  .define(({ input, layers }) => layers.Database.find(input.id));
const model = strictModel([]);

test('a loop agent works without a network, in a test that invokes it', async () => {
  const meta = { runId: 'run', contextId: 'chat' };
  const store = createInMemoryNetworkStore();
  const key = { namespace: 'anonymous', contextId: 'chat' };
  const triggerEvent = UserMessage.makeBound(meta, { text: 'Pay 5' });
  await store.append(key, triggerEvent);
  const model = strictModel([{ toolCalls: [{ toolName: 'pay', input: { amount: 5 } }] }, 'Paid.']);
  const pay = Tool.of({ name: 'pay', description: 'Pays' })
    .input(S.Struct({ amount: S.Number }))
    .rerunAfterCrash(false)
    .define(({ input }) => `paid ${input.amount}`);
  const support = LoopAgent.of('support', { model, tools: [pay] });
  const heard: string[] = [];

  await support.invoke({
    triggerEvent,
    history: createEventHistory(store, meta),
    emit: (event: { readonly name: string; readonly payload: unknown }) => {
      heard.push(event.name);
      void store.append(key, { ...event, meta: { ...meta, agentId: 'support' } });
    },
  });
  expect(heard.filter((name) => !name.endsWith('-delta'))).toEqual([
    'chat.assistant-step',
    'chat.tool-started',
    'chat.tool-finished',
    'chat.assistant-message',
  ]);
  expect(Object.values(resultsIn(model.requests[1]))).toEqual(['paid 5']);
});

describe('LoopAgent.of', () => {
  test('makes an agent like any other', () => {
    const support = LoopAgent.of('support', { model, tools: [find], dependsOn: [Clock] });

    expect(support.getId()).toBe('support');
    expect(support.getListensTo?.()).toEqual([UserMessage, ApprovalDecided]);
    expect(support.getDependencyLayers().map(({ name }) => name)).toEqual(['Clock', 'Database']);
    expectTypeOf(support.getDependencyLayers()).toEqualTypeOf<
      ReadonlyArray<typeof Clock | typeof Database>
    >();
    expect(support.outputSchema).toBeUndefined();
  });

  test.each<[string, object, string]>([
    ['maxSteps', { maxSteps: 0 }, 'maxSteps must be a whole number from 1; got 0.'],
    ['maxSteps', { maxSteps: 1.5 }, 'maxSteps must be a whole number from 1; got 1.5.'],
    ['contextTokens', { contextTokens: 0 }, 'contextTokens must be more than 0; got 0.'],
    ['contextTokens', { contextTokens: Number.NaN }, 'contextTokens must be more than 0; got NaN.'],
    ['retry', { retry: { attempts: 0 } }, 'attempts must be a whole number from 1; got 0.'],
    ['tools', { tools: [find, find] }, 'two tools are named "find"'],
  ])('refuses %s it cannot work with: %o', (_, options, message) => {
    expect(() => LoopAgent.of('support', { model, ...options })).toThrow(message);
  });

  test('keeps the name of the tool for typed answers to itself', () => {
    const tool = Tool.of({ name: 'm4trix_answer', description: 'Mine' })
      .input(S.Struct({}))
      .output(S.String)
      .define(() => 'mine');
    const make = () => LoopAgent.of('support', { model, tools: [tool] });

    expect(make).toThrow(/LoopAgent "support": the name "m4trix_answer" is taken/);
  });

  test('declares the events that tools from elsewhere emit, next to its own', () => {
    const Moved = AgentNetworkEvent.of('order.moved', S.Struct({ id: S.String }));
    const Pinged = AgentNetworkEvent.of('pinged', S.Struct({}), { transient: true });
    const support = LoopAgent.of('support', { model, emits: [Moved, Pinged], tools: () => [] });

    const names = support.getEmits?.().map(({ name }) => name) ?? [];
    expect(names).toEqual(expect.arrayContaining(['chat.assistant-message', 'order.moved']));
    expect(support.getTransientEvents?.()).toContain('pinged');
  });

  test('takes undefined for what is not set', async () => {
    const hello = strictModel(['Hello.']);
    const support = LoopAgent.of('support', {
      model: hello,
      system: undefined,
      maxSteps: undefined,
      contextTokens: undefined,
      retry: undefined,
      tools: undefined,
      dependsOn: undefined,
      emits: undefined,
    });
    const chat = await open(LoopAgent.network(support));
    await chat.send(UserMessage.make({ text: 'Hi' }));

    expect(hello.requests).toEqual([{ messages: [{ role: 'user', content: 'Hi' }] }]);
  });

  test('knows in its functions which layers, inputs and outputs there are', () => {
    const source: ToolSource = () => [];
    LoopAgent.of('support', {
      tools: [find, source],
      dependsOn: [Clock],
      model: ({ layers, principal, conversation }) => {
        expectTypeOf(layers.Clock.now).toEqualTypeOf<number>();
        expectTypeOf(layers.Database.find).returns.toEqualTypeOf<string>();
        expectTypeOf(principal?.id).toEqualTypeOf<string | undefined>();
        expectTypeOf(conversation.summary).toEqualTypeOf<string | undefined>();
        return model;
      },
      summaryModel: async ({ layers, principal }) => {
        expectTypeOf(layers.Clock.now).toEqualTypeOf<number>();
        expectTypeOf(layers.Database.find).returns.toEqualTypeOf<string>();
        expectTypeOf(principal?.id).toEqualTypeOf<string | undefined>();
        return model;
      },
      beforeTool: (call) => {
        expectTypeOf(call.inputOf(find)).toEqualTypeOf<{ readonly id: string } | undefined>();
        return undefined;
      },
      afterTool: (call, result) => {
        expectTypeOf(call.outputOf(find)).toEqualTypeOf<string | undefined>();
        expectTypeOf(result.isError).toEqualTypeOf<boolean | undefined>();
      },
    });
    LoopAgent.of('support', {
      model,
      dependsOn: [Clock],
      tools: ({ layers }) => {
        expectTypeOf(layers.Clock.now).toEqualTypeOf<number>();
        // @ts-expect-error a layer nobody declared
        layers.Database;
        return [find];
      },
    });
    LoopAgent.of('support', {
      model,
      // @ts-expect-error a decision there is not
      beforeTool: () => ({ deny: 'no' }),
    });
    LoopAgent.of('support', {
      model,
      // @ts-expect-error a function that picks no model
      summaryModel: () => 'small',
    });
    // @ts-expect-error there is no agent without a model
    LoopAgent.of('support', { system: 'Hi', retry: false, ...({ model } as object) });
  });
});

test('a network warns once when nobody gets what a loop agent says', () => {
  const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
    const inner = createChannel('inner');
    registerAgent(LoopAgent.of('support', { model })).subscribe(mainChannel).publishTo(inner);
  });

  expect(network.validate().warnings).toMatchObject([
    { code: 'unconsumed-event', event: TextDelta.name },
  ]);
});

describe('LoopAgent.network', () => {
  test('wants the layers of the agent, and gives nobody a warning', async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const shop = strictModel([{ toolCalls: [{ toolName: 'find', input: { id: '7' } }] }, 'Sent.']);
    const support = LoopAgent.of('support', { model: shop, tools: [find] });
    const network = LoopAgent.network(support, { logger });
    expectTypeOf(network).toEqualTypeOf<AgentNetwork<typeof Database>>();

    const chat = await open(network, {
      Database: Database.make({ find: (id) => `Order ${id}` }),
    });
    await chat.send(UserMessage.make({ text: 'Where is order 7?' }));
    expect(resultsIn(shop.requests[1])).toEqual({ 'call-1': 'Order 7' });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(network.validate().warnings).toEqual([]);
  });

  test('has the limits you give it', async () => {
    const support = LoopAgent.of('support', { model: strictModel(['Hi.']) });
    const chat = await open(LoopAgent.network(support, { maxEvents: 1 }));

    const run = await chat.send(UserMessage.make({ text: 'Hi' }));
    expect(run.outcome.status).toBe('failed');
  });
});

/** Posts what a user does to an exposed network, the way a page does. */
async function post(
  handler: (request: Request) => Promise<Response>,
  body: { name: string; payload: unknown },
): Promise<Array<{ name: string; meta: { runId: string }; payload: unknown }>> {
  const headers = { 'content-type': 'application/json' };
  const response = await handler(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  if (!text.includes('data:')) throw new Error(`${response.status} ${text}`);
  return text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)));
}

test('a page follows the chat over HTTP, approvals included', async () => {
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval()
    .define(({ input }) => `${input.amount} refunded`);
  const turns: ScriptedTurn[] = [
    {
      text: ['One ', 'moment.'],
      toolCalls: [{ toolName: 'refund', input: { amount: 5 }, toolCallId: 'r5' }],
    },
    'You have it back.',
  ];
  const support = LoopAgent.of('support', { model: strictModel(turns), tools: [refund] });
  const network = LoopAgent.network(support, { store: createInMemoryNetworkStore() });
  const api = network.expose(registerSSEStream({ triggerEvents: [UserMessage, ApprovalDecided] }));
  const handler = FetchEndpoint.from(api, {
    requestToContextId: () => 'chat',
  }).handler();

  let messages: ReadonlyArray<ChatMessage> = [];
  const follow = async (event: { name: string; payload: unknown }) => {
    for (const received of await post(handler, event)) {
      messages = applyChatEvent(messages, received);
    }
  };
  await follow(UserMessage.make({ text: 'Give me 5 back' }));
  expect(messages).toMatchObject([
    { role: 'user', parts: [{ text: 'Give me 5 back' }] },
    {
      role: 'assistant',
      parts: [{ text: 'One moment.' }, { toolName: 'refund', state: 'awaiting-approval' }],
    },
  ]);
  const [, call] = messages[1]?.parts ?? [];
  if (call?.type !== 'tool-call') throw new Error('There is nothing to decide.');
  await follow(ApprovalDecided.make({ toolCallId: call.toolCallId, approved: true }));
  expect(messages[1]).toMatchObject({
    status: 'done',
    parts: [
      { text: 'One moment.' },
      { state: 'done', output: '5 refunded' },
      { text: 'You have it back.' },
    ],
  });
  expect(AssistantMessage.name).toBe('chat.assistant-message');
});
