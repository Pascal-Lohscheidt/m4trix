/** Tools behind `toolSearch` and `codeTool`: hooks and approvals count for them as for the others. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import { Tool } from '../tool.js';
import { type CodeSandboxOptions, codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentHooks, LoopAgentTools } from './options.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const allows = (toolCallId: string) => ApprovalDecided.make({ toolCallId, approved: true });

const paid = vi.fn();
afterEach(() => paid.mockClear());
const payTool = Tool.of({ name: 'pay', description: 'Pays' })
  .input(S.Struct({ amount: S.Number }))
  .output(S.Struct({ at: S.DateFromString }));
const payOut = ({ input }: { input: { amount: number } }) => {
  paid(input.amount);
  return { at: new Date(0) };
};
const pay = payTool.define(payOut);
const payIfAllowed = payTool.needsApproval(({ amount }) => amount > 100).define(payOut);

const chatWith = async (
  tools: LoopAgentTools,
  turns: ScriptedTurn[],
  hooks: LoopAgentHooks = {},
) => {
  const model = strictModel(turns);
  const support = LoopAgent.of('support', { model, tools, ...hooks });
  return { model, chat: await open(LoopAgent.network(support)) };
};

describe('a tool behind toolSearch', () => {
  const pays = (amount: unknown, toolCallId = `p${amount}`) => ({
    toolName: 'call_tool',
    input: { name: 'pay', input: { amount } },
    toolCallId,
  });

  test('is what the hooks, the events and the page are about', async () => {
    const seen: unknown[] = [];
    const { model, chat } = await chatWith(
      [toolSearch({ tools: [pay] })],
      [{ toolCalls: [pays(5), pays(500), pays(5000)] }, 'Done.'],
      {
        beforeTool: (call) => {
          const input = call.inputOf(pay);
          seen.push([call.toolName, call.input]);
          if (input && input.amount > 1000) return { block: 'too much.' };
          return input && input.amount > 100 ? { input: { amount: 100 } } : undefined;
        },
        afterTool: (call) => {
          seen.push(call.outputOf(pay)?.at);
        },
      },
    );
    const run = await chat.send(says('Pay'));

    expect(seen).toEqual([
      ['pay', { amount: 5 }],
      ['pay', { amount: 500 }],
      ['pay', { amount: 5000 }],
      new Date(0),
      new Date(0),
    ]);
    expect(paid.mock.calls).toEqual([[5], [100]]);
    expect(run.of(ToolStarted)).toMatchObject([{ toolName: 'pay' }, { toolName: 'pay' }]);
    expect(run.of(ToolFinished)).toMatchObject(Array(3).fill({ toolName: 'pay' }));
    expect(resultsIn(model.requests[1])).toEqual({
      p5: { at: '1970-01-01T00:00:00.000Z' },
      p500: { at: '1970-01-01T00:00:00.000Z' },
      p5000: 'This call was not run: too much.',
    });
    expect(chat.calls()).toMatchObject({
      p5: { toolName: 'pay', input: { amount: 5 }, state: 'done' },
      p5000: { toolName: 'pay', input: { amount: 5000 }, state: 'failed' },
    });
  });

  test('is asked about when it needs an approval, and then runs with what was shown', async () => {
    const { model, chat } = await chatWith(
      [toolSearch({ tools: [payIfAllowed] })],
      [{ toolCalls: [pays(5), pays(200), pays(300)] }, 'Done.'],
      {
        beforeTool: (call) => {
          const amount = call.inputOf(payIfAllowed)?.amount;
          return amount === 300
            ? { input: { amount: 299 }, needsApproval: 'A discount.' }
            : undefined;
        },
      },
    );
    const run = await chat.send(says('Pay'));
    const [p200, p300] = [chat.idOf('p200'), chat.idOf('p300')];

    expect(run.of(ApprovalRequested)).toEqual([
      {
        calls: [
          { toolCallId: p200, toolName: 'pay', input: { amount: 200 } },
          { toolCallId: p300, toolName: 'pay', input: { amount: 299 }, reason: 'A discount.' },
        ],
      },
    ]);
    expect(chat.calls()).toMatchObject({
      p200: { toolName: 'pay', input: { amount: 200 }, state: 'awaiting-approval' },
      p300: { toolName: 'pay', input: { amount: 299 }, state: 'awaiting-approval' },
    });
    expect(paid.mock.calls).toEqual([[5]]);

    await chat.send(allows(p200));
    const last = await chat.send(allows(p300));
    expect(paid.mock.calls).toEqual([[5], [200], [299]]);
    expect(last.of(AssistantMessage)).toMatchObject([{ text: 'Done.' }]);
    expect(Object.keys(resultsIn(model.requests[1]))).toEqual(['p5', 'p200', 'p300']);
  });

  test('does not run when it is gone by the time it is allowed', async () => {
    const other = Tool.of({ name: 'other', description: 'Something else' })
      .input(S.Struct({}))
      .output(S.Null)
      .define(() => null);
    let isThere = true;
    const { model, chat } = await chatWith(
      [toolSearch({ tools: () => (isThere ? [payIfAllowed] : [other]) })],
      [{ toolCalls: [pays(200)] }, 'Done.'],
    );
    await chat.send(says('Pay'));
    isThere = false;
    await chat.send(allows(chat.idOf('p200')));

    expect(paid).not.toHaveBeenCalled();
    expect(resultsIn(model.requests[1])).toEqual({
      p200:
        'This call was approved, but it was not run: there is no tool "pay" any more. ' +
        'Your tools are: search_tools, call_tool.',
    });
  });

  test('gives an error when there is none of that name', async () => {
    const beforeTool = vi.fn();
    const { model, chat } = await chatWith(
      [toolSearch({ tools: [pay] })],
      [
        { toolCalls: [{ toolName: 'call_tool', input: { name: 'pray', input: {} } }] },
        { toolCalls: [{ toolName: 'call_tool', input: { input: {} } }] },
        'Done.',
      ],
      { beforeTool },
    );
    await chat.send(says('Pay'));

    expect(beforeTool.mock.calls.map(([call]) => call.toolName)).toEqual([
      'call_tool',
      'call_tool',
    ]);
    expect(Object.values(resultsIn(model.requests[2]))).toEqual([
      'There is no tool "pray"',
      expect.stringContaining('- name: '),
    ]);
  });
});

describe('a tool that code calls', () => {
  /** What the sandbox does with the tools, in place of code. */
  type Code = (call: CodeSandboxOptions['call']) => unknown;
  const runsCode = (code: Code, tool = pay) => [
    codeTool({ tools: [tool], run: (_, { call }) => code(call) }),
  ];
  const turns = (): ScriptedTurn[] => [
    { toolCalls: [{ toolName: 'run_code', toolCallId: 'code', input: { code: '…' } }] },
    'Done.',
  ];
  const messageOf = (call: unknown) =>
    Promise.resolve(call).then(
      () => 'it ran',
      ({ message }: Error) => message,
    );

  test('goes through the hooks, one call after the other', async () => {
    const seen: unknown[] = [];
    const { model, chat } = await chatWith(
      runsCode(async (call) => [
        await call('pay', { amount: 5 }),
        await call('pay', { amount: 500 }),
        await messageOf(call('pay', { amount: 5000 })),
      ]),
      turns(),
      {
        beforeTool: (call) => {
          const input = call.inputOf(pay);
          seen.push([call.toolCallId, call.toolName]);
          if (input && input.amount > 1000) return { block: 'too much.' };
          return input && input.amount > 100 ? { input: { amount: 100 } } : undefined;
        },
        afterTool: (call) => {
          const output = call.outputOf(pay);
          return output && { output: { year: output.at.getUTCFullYear() } };
        },
      },
    );
    const run = await chat.send(says('Pay'));

    const code = chat.idOf('code');
    expect(seen).toEqual([
      [code, 'run_code'],
      [`${code}_1`, 'pay'],
      [`${code}_2`, 'pay'],
      [`${code}_3`, 'pay'],
    ]);
    expect(paid.mock.calls).toEqual([[5], [100]]);
    expect(resultsIn(model.requests[1])).toEqual({
      code: [{ year: 1970 }, { year: 1970 }, 'Tool "pay" failed: This call was not run: too much.'],
    });
    // The page shows what the model did: it ran code.
    expect(run.of(ToolFinished)).toMatchObject([{ toolName: 'run_code' }]);
  });

  test('does not run when it needs an approval: code cannot wait for a person', async () => {
    const { model, chat } = await chatWith(
      runsCode(
        (call) => Promise.all([5, 200, 7].map((amount) => messageOf(call('pay', { amount })))),
        payIfAllowed,
      ),
      turns(),
      {
        beforeTool: (call) =>
          call.inputOf(payIfAllowed)?.amount === 7 ? { needsApproval: 'Unlucky.' } : undefined,
      },
    );
    const run = await chat.send(says('Pay'));

    expect(paid.mock.calls).toEqual([[5]]);
    expect(run.of(ApprovalRequested)).toEqual([]);
    const refused = expect.stringMatching(/^Tool "pay" did not run: a person has to approve it/);
    expect(resultsIn(model.requests[1])).toEqual({ code: ['it ran', refused, refused] });
  });

  test.each([
    'beforeTool',
    'afterTool',
  ] as const)('fails the run when %s throws, also when the code catches it', async (hook) => {
    const { model, chat } = await chatWith(
      runsCode(async (call) => messageOf(call('pay', { amount: 5 }))),
      turns(),
      {
        [hook]: ({ toolName }: { toolName: string }) => {
          if (toolName === 'pay') throw new Error('guardrail is down');
        },
      },
    );
    const run = await chat.send(says('Pay'));

    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: { error: { message: 'guardrail is down' } },
    });
    expect(paid).toHaveBeenCalledTimes(hook === 'beforeTool' ? 0 : 1);
    expect(model.requests).toHaveLength(1);
  });

  test('is cancelled with the code, which is no error of a hook', async () => {
    let started: () => void = () => {};
    const waits = payTool.define(({ signal }) => {
      started();
      return new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('stopped')));
      });
    });
    const { model, chat } = await chatWith(
      runsCode(async (call) => {
        const isStarted = new Promise<void>((resolve) => {
          started = resolve;
        });
        void call('pay', { amount: 5 });
        await isStarted;
        return 'did not wait';
      }, waits),
      turns(),
      { beforeTool: () => undefined },
    );
    const run = await chat.send(says('Pay'));

    expect(run.outcome.status).toBe('completed');
    expect(resultsIn(model.requests[1])).toEqual({ code: 'did not wait' });
  });

  test('is still found when search and code are put into each other', async () => {
    const seen: string[] = [];
    const beforeTool = ({ toolName }: { toolName: string }) => {
      seen.push(toolName);
    };
    const search = toolSearch({ tools: [pay] });
    const inCode = await chatWith(
      [
        codeTool({
          tools: [search],
          run: (_, { call }) => call('call_tool', { name: 'pay', input: { amount: 1 } }),
        }),
      ],
      turns(),
      { beforeTool },
    );
    await inCode.chat.send(says('Pay'));
    expect(seen.splice(0)).toEqual(['run_code', 'pay']);

    const inSearch = await chatWith(
      [toolSearch({ tools: runsCode((call) => call('pay', { amount: 2 })) })],
      [
        {
          toolCalls: [{ toolName: 'call_tool', input: { name: 'run_code', input: { code: '…' } } }],
        },
        'Done.',
      ],
      { beforeTool },
    );
    await inSearch.chat.send(says('Pay'));
    expect(seen).toEqual(['run_code', 'pay']);
    expect(paid.mock.calls).toEqual([[1], [2]]);
  });
});
