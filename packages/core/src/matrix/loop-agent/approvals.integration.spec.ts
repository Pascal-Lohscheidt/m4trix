import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { type Chat, chats } from './open-chat.spec-helper.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const allows = (toolCallId: string) => ApprovalDecided.make({ toolCallId, approved: true });
const refuses = (toolCallId: string, reason?: string) =>
  ApprovalDecided.make({ toolCallId, approved: false, ...(reason ? { reason } : {}) });

const refunded = vi.fn();
afterEach(() => refunded.mockClear());
const refundTool = Tool.of({ name: 'refund', description: 'Gives money back' })
  .input(S.Struct({ amount: S.Number }))
  .output(S.String);
const giveBack = ({ input }: { input: { amount: number } }): string => {
  refunded(input.amount);
  return `${input.amount} refunded`;
};
const refund = refundTool.needsApproval().define(giveBack);
const look = Tool.of({ name: 'look', description: 'Looks something up' })
  .input(S.Struct({}))
  .output(S.String)
  .define(() => 'found');
const refunds = (amount: unknown, toolCallId = `r${amount}`) => ({
  toolName: 'refund',
  input: { amount },
  toolCallId,
});

const chatWith = async (...turns: ScriptedTurn[]) => {
  const model = strictModel(turns);
  const support = LoopAgent.of('support', { model, tools: [refund, look] });
  return { model, chat: await open(LoopAgent.network(support)) };
};
const names = (run: Awaited<ReturnType<Chat['send']>>) =>
  run.events.map(({ name }) => name).filter((name) => !name.endsWith('-delta'));

describe('a call that needs an approval', () => {
  test('is asked about once the others have run, and ends the run', async () => {
    const { model, chat } = await chatWith({
      toolCalls: [refunds(10), { toolName: 'look', toolCallId: 'look' }, refunds(20)],
    });
    const run = await chat.send(says('Refund me'));

    expect(names(run)).toEqual([
      'chat.user-message',
      'chat.assistant-step',
      'chat.tool-started',
      'chat.tool-finished',
      'chat.approval-requested',
      'm4trix:run.completed',
    ]);
    expect(run.of(ToolFinished)).toMatchObject([
      { toolCallId: chat.idOf('look'), output: 'found' },
    ]);
    expect(run.of(ApprovalRequested)).toEqual([
      {
        calls: [
          { toolCallId: chat.idOf('r10'), toolName: 'refund', input: { amount: 10 } },
          { toolCallId: chat.idOf('r20'), toolName: 'refund', input: { amount: 20 } },
        ],
      },
    ]);
    expect(refunded).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(1);
    expect(chat.calls()).toMatchObject({
      r10: { state: 'awaiting-approval' },
      look: { state: 'done' },
    });
  });

  test('runs when allowed, once all of them are decided', async () => {
    const { model, chat } = await chatWith(
      { toolCalls: [refunds(10), refunds(20)] },
      'Half of it.',
    );
    await chat.send(says('Refund me'));

    const [r10, r20] = [chat.idOf('r10'), chat.idOf('r20')];
    const first = await chat.send(allows(r10));
    expect(first.outcome.status).toBe('completed');
    expect(first.of(ApprovalRequested)).toEqual([
      { calls: [{ toolCallId: r20, toolName: 'refund', input: { amount: 20 } }] },
    ]);
    expect(refunded).not.toHaveBeenCalled();
    expect(chat.calls()).toMatchObject({
      r10: { state: 'approved' },
      r20: { state: 'awaiting-approval' },
    });

    const second = await chat.send(refuses(r20, 'Too much.'));
    expect(refunded.mock.calls).toEqual([[10]]);
    expect(second.of(ToolStarted)).toEqual([{ toolCallId: r10, toolName: 'refund' }]);
    expect(second.of(AssistantMessage)).toMatchObject([{ text: 'Half of it.' }]);
    expect(resultsIn(model.requests[1])).toEqual({
      r10: '10 refunded',
      r20: expect.stringContaining('Too much.'),
    });
    expect(chat.calls()).toMatchObject({
      r10: { state: 'done', output: '10 refunded' },
      r20: { state: 'refused', reason: 'Too much.' },
    });
  });

  test('runs once, however many decisions arrive together', async () => {
    const { chat } = await chatWith({ toolCalls: [refunds(10), refunds(20)] }, 'Done.');
    await chat.send(says('Refund me'));
    const [r10, r20] = [chat.idOf('r10'), chat.idOf('r20')];
    const runs = await Promise.all(
      [allows(r10), allows(r20), allows(r10), refuses(r20)].map((one) => chat.send(one)),
    );

    expect(runs.map(({ outcome }) => outcome.status)).toEqual(Array(4).fill('completed'));
    expect(refunded.mock.calls.flat().sort()).toEqual([10, 20]);
    expect(runs.flatMap((run) => run.of(AssistantMessage))).toMatchObject([{ text: 'Done.' }]);
  });

  test('counts as refused when the user writes instead', async () => {
    const { model, chat } = await chatWith({ toolCalls: [refunds(10)] }, 'Fine.', 'Bye.');
    await chat.send(says('Refund me'));
    const run = await chat.send(says('Forget it'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Fine.' }]);
    expect(resultsIn(model.requests[1])).toEqual({
      r10: expect.stringMatching(/not run.*the user, who wrote a new message/),
    });
    expect(model.requests[1]?.messages.slice(-1)).toMatchObject([{ role: 'user' }]);
    expect(chat.calls()).toMatchObject({ r10: { state: 'refused' } });

    // Their yes to what was asked before comes too late.
    const late = await chat.send(allows(chat.idOf('r10')));
    expect(late.outcome.status).toBe('completed');
    expect(late.of(ToolStarted)).toEqual([]);
    expect(refunded).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(2);
    expect((await chat.send(says('Bye'))).outcome.status).toBe('completed');
  });

  test.each<[string, (chat: Chat) => ReturnType<typeof allows>]>([
    ['nobody asked about', (chat) => allows(chat.idOf('look'))],
    ['that does not exist, such as one under the id of the provider', () => allows('r10')],
    ['that was decided already', (chat) => refuses(chat.idOf('r10'))],
  ])('a decision about a call %s runs nothing', async (_, decide) => {
    const { model, chat } = await chatWith(
      { toolCalls: [refunds(10), { toolName: 'look', toolCallId: 'look' }] },
      'Refunded.',
    );
    await chat.send(says('Refund me'));
    await chat.send(allows(chat.idOf('r10')));
    const run = await chat.send(decide(chat));

    expect(names(run)).toEqual(['chat.approval-decided', 'm4trix:run.completed']);
    expect(refunded.mock.calls).toEqual([[10]]);
    expect(model.requests).toHaveLength(2);
    expect(chat.calls()).toMatchObject({ r10: { state: 'done' } });
  });

  test('does not run for a yes to an older one, although the provider gave both the same id', async () => {
    const same = (amount: number) => ({ toolCalls: [refunds(amount, 'functions.refund:0')] });
    const { chat } = await chatWith(same(5), same(5_000), 'Not that one.');
    await chat.send(says('Refund 5'));
    const small = chat.idOf('functions.refund:0');
    const run = await chat.send(says('Refund 5000'));
    expect(run.of(ApprovalRequested)[0]?.calls).toHaveLength(1);

    await chat.send(allows(small));
    expect(refunded).not.toHaveBeenCalled();
    await chat.send(allows(chat.idOf('functions.refund:0')));
    expect(refunded.mock.calls).toEqual([[5_000]]);
  });

  test('is not asked about when it could not run anyway', async () => {
    const { model, chat } = await chatWith({ toolCalls: [refunds('ten')] }, 'How much?');
    const run = await chat.send(says('Refund me'));

    expect(run.of(ApprovalRequested)).toEqual([]);
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'How much?' }]);
    expect(Object.values(resultsIn(model.requests[1]))).toEqual([
      expect.stringContaining('amount'),
    ]);
  });

  test('can be decided in another process, by an agent that lost the tool', async () => {
    const store = createInMemoryNetworkStore();
    const model = strictModel([
      { toolCalls: [refunds(10)] },
      { toolCalls: [refunds(20)] },
      'Sorry.',
    ]);
    const start = (tools: [typeof refund] | [typeof look]) =>
      open(LoopAgent.network(LoopAgent.of('support', { model, tools }), { store }));
    const first = await start([refund]);
    await first.send(says('Refund me'));
    const second = await start([refund]);
    await second.send(allows(first.idOf('r10')));
    expect(refunded.mock.calls).toEqual([[10]]);

    const last = await (await start([look])).send(allows(second.idOf('r20')));
    expect(last.of(AssistantMessage)).toMatchObject([{ text: 'Sorry.' }]);
    expect(resultsIn(model.requests[2])).toMatchObject({
      r20: expect.stringContaining('there is no tool "refund" any more. Your tools are: look.'),
    });
  });

  test('does not start the count of steps anew', async () => {
    const model = strictModel([{ toolCalls: [refunds(10)] }, 'Done.']);
    const support = LoopAgent.of('support', { model, tools: [refund], maxSteps: 2 });
    const chat = await open(LoopAgent.network(support));
    await chat.send(says('Refund me'));
    const run = await chat.send(allows(chat.idOf('r10')));

    expect(model.requests[1]?.toolChoice).toBe('none');
    expect(run.of(AssistantMessage)).toMatchObject([{ stopped: 'max-steps' }]);
  });
});

describe('who says that a call needs an approval', () => {
  test('a rule of the tool; one that throws means yes', async () => {
    const byRule = refundTool
      .needsApproval(async ({ amount }, { principal }) => {
        if (amount === 0) throw new Error('strange');
        return amount > 100 && principal?.id !== 'boss';
      })
      .define(giveBack);
    const all = { toolCalls: [refunds(0), refunds(50), refunds(500)] };
    const model = strictModel([all, all, 'Done.']);
    const support = LoopAgent.of('support', { model, tools: [byRule] });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Refund me'));
    const boss = await chat.send(says('Refund me'), { contextId: 'boss', principalId: 'boss' });

    const asked = [run, boss].map((one) =>
      one.of(ApprovalRequested).flatMap(({ calls }) => calls.map(({ input }) => input)),
    );
    expect(asked).toEqual([[{ amount: 0 }, { amount: 500 }], [{ amount: 0 }]]);
    expect(refunded.mock.calls).toEqual([[50], [50], [500]]);
  });

  test('beforeTool, with a reason, and what is approved is what was shown', async () => {
    const model = strictModel([{ toolCalls: [refunds(5), refunds(10), refunds(20)] }, 'Done.']);
    const beforeTool = vi.fn((call: { input: unknown }) => {
      const { amount } = call.input as { amount: number };
      if (amount === 5) return { needsApproval: 'A small one.' };
      return amount === 10
        ? { input: { amount: 9 }, needsApproval: 'A fee is due.' }
        : { input: { amount: 19 } };
    });
    const byRule = refundTool.needsApproval(({ amount }) => amount === 19).define(giveBack);
    const support = LoopAgent.of('support', { model, tools: [byRule], beforeTool });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Refund me'));

    const ids = ['r5', 'r10', 'r20'].map((given) => chat.idOf(given));
    expect(run.of(ApprovalRequested)[0]?.calls).toEqual([
      { toolCallId: ids[0], toolName: 'refund', input: { amount: 5 }, reason: 'A small one.' },
      { toolCallId: ids[1], toolName: 'refund', input: { amount: 9 }, reason: 'A fee is due.' },
      { toolCallId: ids[2], toolName: 'refund', input: { amount: 19 } },
    ]);
    expect(chat.calls()).toMatchObject({ r10: { input: { amount: 9 }, reason: 'A fee is due.' } });

    for (const id of ids) await chat.send(allows(id));
    expect(refunded.mock.calls).toEqual([[5], [9], [19]]);
    // The hook is not asked again about what a person has decided.
    expect(beforeTool).toHaveBeenCalledTimes(3);
  });
});

test('two chats do not see the approvals of each other', async () => {
  const { chat } = await chatWith({ toolCalls: [refunds(10)] }, 'Hello.');
  await chat.send(says('Refund me'));
  const run = await chat.send(allows(chat.idOf('r10')), { contextId: 'other' });

  expect(run.outcome.status).toBe('completed');
  expect(run.of(AssistantStep)).toEqual([]);
  expect(refunded).not.toHaveBeenCalled();
});
