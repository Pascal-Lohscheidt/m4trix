/**
 * A chat goes on in another process when its own one is killed, whatever that was at: before each
 * call of the store that a turn makes, and after it.
 */
import { Schema as S } from 'effect';
import { describe, expect, test } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { useFakeProcesses } from '../agent-network/processes.spec-helper.js';
import { AssistantMessage, UserMessage } from '../chat/events.js';
import type { ConversationEntry } from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import type { ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { LoopAgent } from './loop-agent.js';
import {
  callsOn,
  killedAtEachCall,
  type MortalChat,
  type NetworkFor,
  type Sent,
  twiceIn,
} from './mortal-chat.spec-helper.js';
import { textOf } from './model-step.js';
import type { LoopToolCall } from './options.js';
import { type StrictModel, strictModel } from './strict-model.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';

useFakeProcesses();

const nr = S.Struct({ nr: S.Number });
/** Long enough for all else that goes on: time passes in steps of 100 ms here. */
const moment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 500));

/** A tool that notes which calls it has worked on, and takes some time. */
const reader = (ran: string[]) =>
  Tool.of({ name: 'read', description: 'Reads a page' })
    .input(nr)
    .output(S.String)
    .define(async ({ input, toolCallId }) => {
      ran.push(toolCallId);
      await moment();
      if (input.nr === 3) throw new Error('out of order');
      return `page ${input.nr}`;
    });

/** Models that all answer the same: `answer` says what, by the request. */
const models = (answer: (request: ModelRequest, step: number) => ScriptedTurn) => {
  const all: StrictModel[] = [];
  return {
    make: () => {
      const model = strictModel((request) => {
        const { messages } = request;
        const from = messages.map(({ role }) => role).lastIndexOf('user');
        const steps = messages.slice(from).filter(({ role }) => role === 'assistant');
        return answer(request, steps.length);
      });
      all.push(model);
      return model;
    },
    refused: () => all.flatMap(({ refused }) => [...refused]),
  };
};

const reads = (...pages: number[]) => ({
  reasoning: 'Hm.',
  text: ['Let me', ' look.'],
  toolCalls: pages.map((page) => ({ toolName: 'read', input: { nr: page } })),
});

/** A play whose agents all have the same `options`, but models of their own. */
const agents = (
  { make }: ReturnType<typeof models>,
  options: Omit<Parameters<typeof LoopAgent.of>[1], 'model'>,
): NetworkFor => {
  const agent = LoopAgent.of('support', { ...options, model: make() });
  return (setup) => LoopAgent.network(agent as never, setup);
};

/** How many messages of the user a request has: several in a row may be one for the model. */
const writtenIn = (messages: ModelRequest['messages']): number =>
  messages.flatMap(({ role, content }): unknown[] =>
    role !== 'user' ? [] : typeof content === 'string' ? [content] : [...content],
  ).length;

/** What is true of every chat: nothing is twice in the log, and every request was valid. */
const expectWhole = async (chat: MortalChat, { refused }: ReturnType<typeof models>) => {
  expect(refused()).toEqual([]);
  expect(twiceIn(await chat.events())).toEqual([]);
};
const textIn = (data: ConversationEntry): string =>
  data.kind === 'step' || data.kind === 'answer' ? textOf(data.message) : data.kind;
const outputsOn = async (chat: MortalChat) =>
  callsOn(await chat.page()).map(({ output }) => output);

describe('a turn whose process is killed at any call of the store', () => {
  test('ends as if nothing had happened', async () => {
    const played = await killedAtEachCall(async (open) => {
      const ran: string[] = [];
      const answers = models((_, step) =>
        step === 0 ? reads(1, 2, 3) : step === 1 ? reads(4) : 'It is over.',
      );
      const chat = await open(() => agents(answers, { tools: [reader(ran)] }));
      const sent = await chat.send(UserMessage.make({ text: 'Hi' }));

      expect(sent?.outcome).toMatchObject({ status: 'completed' });
      await expectWhole(chat, answers);
      expect((await chat.page())[1]).toMatchObject({ status: 'done' });
      expect(await outputsOn(chat)).toEqual(['page 1', 'page 2', 'out of order', 'page 4']);
      expect(new Set(ran).size).toBe(4);
    });
    expect(played).toBeGreaterThan(30);
  }, 60_000);

  test('reads what the user writes meanwhile, once', async () => {
    await killedAtEachCall(async (open) => {
      const answers = models(({ messages }, step) => {
        const users = writtenIn(messages);
        return users === 1 && step === 0 ? reads(1) : `Answer to ${users}.`;
      });
      let onRead = (): void => {};
      const read = Tool.of({ name: 'read', description: 'Reads a page' })
        .input(nr)
        .output(S.String)
        .define(async () => {
          onRead();
          await moment();
          return 'page';
        });
      const chat = await open(() => agents(answers, { tools: [read] }));
      const second = new Promise<Sent | undefined>((resolve) => {
        onRead = () => {
          onRead = () => {};
          resolve(chat.send(UserMessage.make({ text: 'And this?' }), 'steer'));
        };
      });
      await chat.send(UserMessage.make({ text: 'Hi' }), 'steer');
      await second;

      await expectWhole(chat, answers);
      const { segments } = await chat.conversation();
      const said = segments.map(({ data }) => (data.kind === 'answer' ? data.text : data.kind));
      // Where the server died first, the message may have had to wait for the next turn.
      expect([
        ['user', 'step', 'user', 'Answer to 2.'],
        ['user', 'step', 'Answer to 1.', 'user', 'Answer to 2.'],
      ]).toContainEqual(said);
      expect((await chat.page()).at(-1)).toMatchObject({ status: 'done' });
    });
  }, 60_000);

  test.each([
    ['sends that again when the server is gone', true],
    ['has closed the page by then', false],
  ])(
    'has the answer in the middle of which the user wrote, who %s',
    async (_, isPatient) => {
      let lost = 0;
      await killedAtEachCall(async (open) => {
        let onAnswer = (): void => {};
        const answers = models(({ messages }) => {
          onAnswer();
          return { text: ['Answer', ` to ${writtenIn(messages)}.`], waitFor: moment() };
        });
        const chat = await open(() => agents(answers, {}));
        const second = new Promise<Sent | undefined>((resolve) => {
          onAnswer = () => {
            onAnswer = () => {};
            resolve(chat.send(UserMessage.make({ text: 'And this?' }), 'steer', isPatient));
          };
        });
        await chat.send(UserMessage.make({ text: 'Hi' }), 'steer');
        await second;
        await chat.quiet();

        await expectWhole(chat, answers);
        const { segments } = await chat.conversation();
        const texts = segments.map(({ data }) => (data.kind === 'user' ? data.text : textIn(data)));
        // The next server may have had both before it asked the model again.
        expect([
          ['Hi', 'Answer to 1.', 'And this?', 'Answer to 2.'],
          ['Hi', 'And this?', 'Answer to 2.'],
          ...(isPatient ? [] : [['Hi', 'Answer to 1.']]),
        ]).toContainEqual(texts);
        if (texts.length === 2) lost += 1;
        const replies = (await chat.page()).filter(({ role }) => role === 'assistant');
        expect(replies.every((reply) => 'status' in reply && reply.status === 'done')).toBe(true);
      });
      expect(lost > 0).toBe(!isPatient);
    },
    60_000,
  );

  test('goes on in the network of an app where others listen to the answer', async () => {
    await killedAtEachCall(async (open) => {
      const answers = models((_, step) => (step === 0 ? reads(1) : 'It is over.'));
      const ran: string[] = [];
      const noted: string[] = [];
      const network = (): NetworkFor => {
        const support = LoopAgent.of('support', { model: answers.make(), tools: [reader(ran)] });
        const clerk = Agent.of('clerk')
          .listensTo([AssistantMessage])
          .logic(async ({ triggerEvent, signal }) => {
            await moment();
            await moment();
            if (!signal.aborted) noted.push(triggerEvent.payload.text);
          });
        return (setup) =>
          AgentNetwork.setup(({ mainChannel, registerAgent }) => {
            registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
            registerAgent(clerk).subscribe(mainChannel);
          }, setup);
      };
      const chat = await open(network);
      const sent = await chat.send(UserMessage.make({ text: 'Hi' }));

      expect(sent?.outcome).toMatchObject({ status: 'completed', payload: { reason: 'settled' } });
      expect(new Set(noted)).toEqual(new Set(['It is over.']));
      await expectWhole(chat, answers);
      expect((await chat.page())[1]).toMatchObject({ status: 'done' });
    });
  }, 60_000);

  test('has a sub-agent end the task that it is at', async () => {
    await killedAtEachCall(async (open) => {
      const ran: string[] = [];
      const answers = models((_, step) => (step === 0 ? reads(1, 2) : 'Found it.'));
      const main = models((_, step) =>
        step === 0
          ? {
              text: 'I have that looked up.',
              toolCalls: ['this', 'that'].map((task) => ({
                toolName: 'research',
                input: { task },
              })),
            }
          : 'It is over.',
      );
      const network = (): NetworkFor => {
        const research = subAgentTool('research', {
          description: 'Looks into it',
          model: answers.make(),
          tools: [reader(ran)],
        });
        return agents(main, { tools: [research] });
      };
      const chat = await open(network);
      await chat.send(UserMessage.make({ text: 'Hi' }));

      await expectWhole(chat, main);
      expect(answers.refused()).toEqual([]);
      expect(await outputsOn(chat)).toEqual(['Found it.', 'Found it.']);
      expect(new Set(ran).size).toBe(4);
      expect(await chat.begun()).toBe(3);
    });
  }, 60_000);

  test('has every tool run once more at most, also behind others, and begins no run twice', async () => {
    await killedAtEachCall(async (open) => {
      const ran: string[] = [];
      const seen: string[] = [];
      const small = models((_, step) => (step === 0 ? reads(1) : 'Found it.'));
      const main = models((_, step) =>
        step === 0
          ? {
              toolCalls: [
                { toolName: 'call_tool', input: { name: 'read', input: { nr: 2 } } },
                { toolName: 'call_tool', input: { name: 'research', input: { task: 'this' } } },
                { toolName: 'run_code', input: { code: '…' } },
              ],
            }
          : 'It is over.',
      );
      const network = (): NetworkFor => {
        const read = reader(ran);
        const research = subAgentTool('research', {
          description: 'Looks into it',
          model: small.make(),
          tools: [read],
        });
        const code = codeTool({
          tools: [read, research],
          run: async (_, { call }) => [
            await call('read', { nr: 4 }),
            await call('research', { task: 'that' }),
          ],
        });
        const beforeTool = ({ toolCallId, toolName }: LoopToolCall): void => {
          seen.push(`${toolCallId} ${toolName}`);
        };
        return agents(main, { tools: [toolSearch({ tools: [read, research] }), code], beforeTool });
      };
      const chat = await open(network);
      await chat.send(UserMessage.make({ text: 'Hi' }));

      await expectWhole(chat, main);
      expect(small.refused()).toEqual([]);
      expect(await outputsOn(chat)).toEqual([...['page 2', 'Found it.', ['page 4', 'Found it.']]]);
      expect(await chat.begun()).toBe(3);
      // Hooks are asked again about what is done again, with the same ids.
      expect(new Set(seen).size).toBe(5);
      expect(new Set(ran).size).toBe(4);
    });
  }, 60_000);

  test('has an answer of the wanted type', async () => {
    await killedAtEachCall(async (open) => {
      const answers = models((_, step) =>
        step === 0
          ? reads(1)
          : step === 1
            ? { toolCalls: [{ toolName: ANSWER_TOOL_NAME, input: { nr: 'one' } }] }
            : { toolCalls: [{ toolName: ANSWER_TOOL_NAME, input: { nr: 1 } }] },
      );
      const chat = await open(() => agents(answers, { tools: [reader([])], output: nr }));
      await chat.send(UserMessage.make({ text: 'Hi' }));

      await expectWhole(chat, answers);
      expect(await chat.of(AssistantMessage)).toMatchObject([{ output: { nr: 1 } }]);
      expect((await chat.page())[1]).toMatchObject({ status: 'done', output: { nr: 1 } });
    });
  }, 60_000);

  test('goes on with a summary of what was before', async () => {
    let summaries = 0;
    await killedAtEachCall(async (open) => {
      const answers = models(({ messages }) => {
        const pages = [...JSON.stringify(messages).matchAll(/page (\d+) x/g)];
        const newest = Math.max(0, ...pages.map(([, page]) => Number(page)));
        const said = JSON.stringify(messages).includes('Page 3 was read') ? 3 : 0;
        const page = Math.max(newest, said);
        return page < 6 ? reads(page + 1) : 'It is over.';
      });
      const summaryModel = models(({ messages }) => {
        const pages = [...JSON.stringify(messages).matchAll(/page (\d+) x/g)];
        summaries += 1;
        return `Page ${pages.at(-1)?.[1]} was read.`;
      });
      const long = Tool.of({ name: 'read', description: 'Reads a page' })
        .input(nr)
        .output(S.String)
        .define(({ input }) => `page ${input.nr} ${'x'.repeat(900)}`);
      const chat = await open(() =>
        agents(answers, {
          tools: [long],
          contextTokens: 1_000,
          summaryModel: summaryModel.make(),
        }),
      );
      const sent = await chat.send(UserMessage.make({ text: 'Hi' }));

      expect(sent?.outcome).toMatchObject({ status: 'completed' });
      // After a cut the model takes back no thought: then it is asked again without them.
      const refused = answers.refused().filter((why) => !/^\d+ thinking blocks are/.test(why));
      await expectWhole(chat, { ...answers, refused: () => refused });
      expect(summaryModel.refused()).toEqual([]);
      const pages = callsOn(await chat.page()).map(({ input }) => (input as { nr: number }).nr);
      expect(pages).toEqual([1, 2, 3, 4, 5, 6]);
    });
    expect(summaries).toBeGreaterThan(0);
  }, 60_000);
});
