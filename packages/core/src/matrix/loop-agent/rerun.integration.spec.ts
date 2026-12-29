/**
 * `Tool#rerunAfterCrash`: what becomes of a call that was at work when the server was killed. The calls count
 * what a tool did, in all processes together.
 */
import { Schema as S } from 'effect';
import { describe, expect, test } from 'vitest';
import { soon, useFakeProcesses } from '../agent-network/processes.spec-helper.js';
import type { DieAt, StoreCall } from '../agent-network/recovery.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import { Tool } from '../tool.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import {
  agents,
  callsOn,
  expectWhole,
  killedAtEachCall,
  type MortalChat,
  models,
  moment,
  mortalChat,
  type NetworkFor,
  outputsOn,
  twiceIn,
  until,
} from './mortal-chat.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';
import { nobodyKnows } from './tool-results.js';

useFakeProcesses();

/** What the page says of a call that nobody knows the result of. */
const UNKNOWN = 'outcome-unknown';
const hi = UserMessage.make({ text: 'Hi' });
const amount = S.Struct({ amount: S.Number });
const payTool = Tool.of({ name: 'pay', description: 'Pays' }).input(amount).output(S.String);
/** What a tool does that notes each payment as soon as it begins. */
const pays =
  (paid: number[]) =>
  async ({ input }: { readonly input: typeof amount.Type }): Promise<string> => {
    paid.push(input.amount);
    await moment();
    return `paid ${input.amount}`;
  };
const call = (sum: number, toolName = 'pay') => ({ toolName, input: { amount: sum } });
/** No payment was made twice. */
const expectOnce = (paid: number[]): void => expect([...new Set(paid)]).toEqual(paid);

describe('a tool that must not run again', () => {
  test('runs once at most, whatever runs at the same time, and the model is told so', async () => {
    let unknown = 0;
    await killedAtEachCall(async (open) => {
      const [paid, read]: number[][] = [[], []];
      const answers = models((_, step) =>
        step === 0
          ? { text: 'Both.', toolCalls: [call(1), call(2, 'look'), call(3)] }
          : 'It is over.',
      );
      const look = Tool.of({ name: 'look', description: 'Looks' })
        .input(amount)
        .output(S.String)
        .define(pays(read as number[]));
      const pay = payTool.rerunAfterCrash(false).define(pays(paid as number[]));
      const chat = await open(() => agents(answers, { tools: [pay, look] }));
      await chat.send(hi);

      await expectWhole(chat, answers);
      expectOnce(paid as number[]);
      const [one, two, three] = await outputsOn(chat);
      expect([UNKNOWN, 'paid 1']).toContain(one);
      expect(two).toBe('paid 2');
      expect([UNKNOWN, 'paid 3']).toContain(three);
      // What nobody knows is never said of a payment that nobody had begun.
      const started = await chat.of(ToolStarted);
      expect(started).toHaveLength(3);
      unknown += [one, three].filter((output) => output === UNKNOWN).length;
      expect((await chat.page())[1]).toMatchObject({ status: 'done' });
    });
    expect(unknown).toBeGreaterThan(5);
  }, 60_000);

  test('is one that somebody has approved, by its own rule or by that of a hook', async () => {
    let unknown = 0;
    await killedAtEachCall(async (open) => {
      const paid: number[] = [];
      const asked: number[] = [];
      const answers = models((_, step) =>
        step === 0 ? { toolCalls: [call(1), call(2, 'wire')] } : 'It is over.',
      );
      const wire = Tool.of({ name: 'wire', description: 'Pays, too' })
        .input(amount)
        .output(S.String)
        .define(pays(paid));
      const chat = await open(() =>
        agents(answers, {
          tools: [payTool.needsApproval().define(pays(paid)), wire],
          beforeTool: ({ toolName, input }) => {
            asked.push((input as typeof amount.Type).amount);
            return toolName === 'wire' ? { needsApproval: 'Who is it?' } : undefined;
          },
        }),
      );
      await chat.send(hi);
      for (const { toolCallId } of callsOn(await chat.page())) {
        await chat.send(ApprovalDecided.make({ toolCallId, approved: true }));
      }

      await expectWhole(chat, answers);
      expectOnce(paid);
      const outputs = await outputsOn(chat);
      expect([UNKNOWN, 'paid 1']).toContain(outputs[0]);
      expect([UNKNOWN, 'paid 2']).toContain(outputs[1]);
      unknown += outputs.filter((output) => output === UNKNOWN).length;
      const [first, ...more] = await chat.of(ApprovalRequested);
      expect(first?.calls).toHaveLength(2);
      expect(more).toMatchObject([
        { calls: [{ toolCallId: callsOn(chat.live())[1]?.toolCallId }] },
      ]);
    });
    expect(unknown).toBeGreaterThan(3);
  }, 60_000);

  test('runs once also behind toolSearch, in a sub-agent and in code', async () => {
    let unknown = 0;
    await killedAtEachCall(async (open) => {
      const paid: number[] = [];
      const main = models((_, step) =>
        step === 0
          ? {
              toolCalls: [
                { toolName: 'call_tool', input: { name: 'pay', input: { amount: 1 } } },
                { toolName: 'clerk', input: { task: 'Pay 2' } },
                { toolName: 'run_code', input: { code: '…' } },
              ],
            }
          : 'It is over.',
      );
      const small = models((_, step) => (step === 0 ? { toolCalls: [call(2)] } : 'Done.'));
      const network = (): NetworkFor => {
        const pay = payTool.rerunAfterCrash(false).define(pays(paid));
        const clerk = subAgentTool('clerk', {
          description: 'Does it',
          model: small.make(),
          tools: [pay],
        });
        const code = codeTool({
          tools: [pay],
          run: async (_, { call }) => [
            await call('pay', { amount: 3 }),
            await call('pay', { amount: 4 }),
          ],
        });
        return agents(main, { tools: [toolSearch({ tools: [pay] }), clerk, code] });
      };
      const chat = await open(network);
      await chat.send(hi);

      await expectWhole(chat, main);
      expect(small.refused()).toEqual([]);
      expectOnce(paid);
      expect(await chat.begun()).toBe(2);
      const outputs = await outputsOn(chat);
      expect([UNKNOWN, 'paid 1']).toContain(outputs[0]);
      expect(outputs[1]).toBe('Done.');
      expect([UNKNOWN, ['paid 3', 'paid 4']]).toContainEqual(outputs[2]);
      unknown += outputs.filter((output) => output === UNKNOWN).length;
    });
    expect(unknown).toBeGreaterThan(3);
  }, 60_000);
});

test('a tool that must not run again does not begin when the turn is stopped right before it', async () => {
  const [paid, looked]: number[][] = [[], []];
  const answers = models(() => ({ toolCalls: [call(1), call(2, 'look')] }));
  const look = Tool.of({ name: 'look', description: 'Looks' })
    .input(amount)
    .output(S.String)
    .define(pays(looked as number[]));
  const memory = createInMemoryNetworkStore();
  let isAsked = false;
  let goOn = (): void => {};
  const held = new Promise<void>((resolve) => {
    goOn = resolve;
  });
  const store: typeof memory = {
    ...memory,
    append: async (key, event, guard) => {
      if (event.name === ToolStarted.name) {
        isAsked = true;
        await held;
      }
      return memory.append(key, event, guard);
    },
  };
  const tools = [payTool.rerunAfterCrash(false).define(pays(paid as number[])), look];
  const app = await agents(answers, { tools })({ store }).start();
  await soon(
    (async () => {
      const run = await app.start(hi, { contextId: 'chat' });
      await until(() => expect(isAsked).toBe(true));
      const cancelled = run.cancel();
      goOn();
      await cancelled;
      await app.stop();
    })(),
  );
  // The other one waits for nothing.
  expect({ paid, looked }).toEqual({ paid: [], looked: [2] });
});

describe('a tool that may run again', () => {
  test('does so with the input that was approved, and nobody is asked again', async () => {
    let again = 0;
    await killedAtEachCall(async (open) => {
      const paid: number[] = [];
      const answers = models((_, step) => (step === 0 ? { toolCalls: [call(5)] } : 'It is over.'));
      const pay = payTool.needsApproval().rerunAfterCrash(true).define(pays(paid));
      const chat = await open(() =>
        agents(answers, { tools: [pay], beforeTool: () => ({ input: { amount: 4 } }) }),
      );
      await chat.send(hi);
      const [asked] = callsOn(await chat.page());
      await chat.send(
        ApprovalDecided.make({ toolCallId: asked?.toolCallId as string, approved: true }),
      );

      await expectWhole(chat, answers);
      expect(await outputsOn(chat)).toEqual(['paid 4']);
      expect(await chat.of(ApprovalRequested)).toHaveLength(1);
      again += paid.length - 1;
    });
    expect(again).toBeGreaterThan(3);
  }, 60_000);

  /** Kills the first server once a payment is under way. The next one has other `options`. */
  const killedInTheMiddle = async (
    options: (n: number, paid: number[]) => Parameters<typeof agents>[1],
    check: (chat: MortalChat, paid: number[]) => Promise<void>,
  ): Promise<void> => {
    const paid: number[] = [];
    const answers = models((_, step) => (step === 0 ? { toolCalls: [call(1)] } : 'It is over.'));
    const dieAt: DieAt = ({ event }) => (event === 'chat.tool-finished' ? 'before' : undefined);
    const chat = await mortalChat((n) => ({
      network: agents(answers, options(n, paid)),
      ...(n === 0 && { dieAt }),
    }));
    await soon(
      (async () => {
        await chat.send(hi);
        // Not what the model refused: it takes no thoughts from before its tools were others.
        expect(twiceIn(await chat.events())).toEqual([]);
        await check(chat, paid);
      })(),
    );
  };

  test('does not when a hook or its rule has something against it by then', async () => {
    const pay = (paid: number[]) => payTool.define(pays(paid));
    await killedInTheMiddle(
      (n, paid) => ({
        tools: [pay(paid)],
        beforeTool: () => (n === 0 ? undefined : { block: 'the shop is closed.' }),
      }),
      async (chat, paid) => {
        expect(paid).toEqual([1]);
        expect(await outputsOn(chat)).toEqual([UNKNOWN]);
      },
    );
    await killedInTheMiddle(
      (n, paid) => ({
        tools: [pay(paid)],
        beforeTool: () => (n ? { needsApproval: 'Why?' } : undefined),
      }),
      async (chat, paid) => {
        expect(paid).toEqual([1]);
        expect(await outputsOn(chat)).toEqual([UNKNOWN]);
        expect(await chat.of(ApprovalRequested)).toEqual([]);
      },
    );
  });

  test('cannot when the next version of the app does not have it', async () => {
    await killedInTheMiddle(
      (n, paid) => ({ tools: n === 0 ? [payTool.define(pays(paid))] : [] }),
      async (chat) => {
        expect(await chat.of(ToolFinished)).toMatchObject([{ toolName: 'pay', ...nobodyKnows() }]);
      },
    );
  });
});

describe('what it costs', () => {
  /** What the store was called with in a turn with one payment, and how far that was at its start. */
  const costOf = async (rerunAfterCrash: boolean | undefined) => {
    const calls: StoreCall[] = [];
    let begunAfter: string[] = [];
    const answers = models((_, step) => (step === 0 ? { toolCalls: [call(1)] } : 'It is over.'));
    const tool = rerunAfterCrash === undefined ? payTool : payTool.rerunAfterCrash(rerunAfterCrash);
    const pay = tool.define(async () => {
      begunAfter = (await chat.events()).map(({ name }) => name);
      return 'paid';
    });
    const chat: MortalChat = await mortalChat(() => ({
      network: agents(answers, { tools: [pay] }),
      dieAt: (one) => {
        if (one.name !== 'runs.claim' && one.name !== 'runs.heartbeat') calls.push(one);
        return undefined;
      },
    }));
    await soon(chat.send(hi));
    return { calls: calls.map(({ name, event }) => `${name} ${event ?? ''}`), begunAfter };
  };

  test('is nothing without it, and one call of the store to wait for with it', async () => {
    const [usual, again, once] = [await costOf(undefined), await costOf(true), await costOf(false)];
    expect(again.calls).toEqual(usual.calls);
    expect(once.calls).toEqual(usual.calls);
    expect(usual.begunAfter).not.toContain(ToolStarted.name);
    expect(again.begunAfter).not.toContain(ToolStarted.name);
    expect(once.begunAfter).toContain(ToolStarted.name);
  });
});
