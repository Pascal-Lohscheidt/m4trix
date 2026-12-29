/**
 * A task in the background, when the process is gone that it was begun in, or that worked on it, or
 * that was about to say what came of it.
 */
import { describe, expect, test } from 'vitest';
import { useFakeProcesses } from '../agent-network/processes.spec-helper.js';
import type { ChatToolPart } from '../chat/chat-message.js';
import { ApprovalDecided, TaskFinished, UserMessage } from '../chat/events.js';
import type { ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import {
  agents,
  callsOn,
  expectWhole,
  killedAtEachCall,
  models,
  moment,
} from './mortal-chat.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';

useFakeProcesses();

const hi = UserMessage.make({ text: 'Hi' });
const dig = (task: string) => ({ toolName: 'dig', input: { task } });

const looks = { toolCalls: [{ toolName: 'look', input: {} }] };

/** The last thing that the model was told. */
const lastOf = ({ messages }: ModelRequest): string => JSON.stringify(messages.at(-1));

describe('a task in the background whose process is killed at any call of the store', () => {
  test('is begun once, and told of once, with its answer', async () => {
    const played = await killedAtEachCall(async (open) => {
      const main = models((request, step) => {
        const last = lastOf(request);
        if (last.includes('42')) return 'It is 42.';
        return step === 0 ? { toolCalls: [dig('Find it')] } : 'It is on its way.';
      });
      const small = models(() => ({ text: '42', waitFor: moment() }));
      const chat = await open(() =>
        agents(main, {
          tools: [
            subAgentTool('dig', { description: 'Digs', model: small.make(), background: true }),
          ],
        }),
      );
      await chat.send(hi);
      await chat.quiet();

      await expectWhole(chat, main);
      expect(small.refused()).toEqual([]);
      const [call, ...more] = callsOn(await chat.page());
      expect(more).toEqual([]);
      expect(call).toMatchObject({ background: 'done', output: '42' });
      expect(await chat.of(TaskFinished)).toMatchObject([{ output: '42' }]);
      // The turn, the task, and the run that tells what came of it, if the turn was over.
      expect(await chat.tasksOf('dig')).toBe(1);
      expect(chat.live().at(-1)?.parts).toMatchObject([{ text: 'It is 42.' }]);
    });
    expect(played).toBeGreaterThan(30);
  }, 60_000);

  test('is told of in the turn that is still at work, by a hook as well, also when it ends early', async () => {
    const outputs = new Set<string>();
    await killedAtEachCall(async (open) => {
      const main = models(({ messages }) => {
        if (messages.length === 1) {
          return {
            toolCalls: [
              dig('Find it'),
              { toolName: 'call_tool', input: { name: 'dig', input: { task: 'Find more' } } },
              { toolName: 'wait', input: {} },
            ],
          };
        }
        // Once both are told of, wherever that is.
        const notes = JSON.stringify(messages).split('A note of the app').length - 1;
        return `Told of ${notes}.`;
      });
      const small = models(({ messages }, step) => {
        if (JSON.stringify(messages).includes('Find more'))
          return { text: 'more', waitFor: moment() };
        return { ...(step < 2 && { text: `Step ${step}.` }), ...looks };
      });
      const wait = Tool.of({ name: 'wait', description: 'Waits' }).define(async () => {
        for (let i = 0; i < 6; i++) await moment();
        return 'waited';
      });
      const look = Tool.of({ name: 'look', description: 'Looks' }).define(() => 'nothing');
      const seen: string[] = [];
      const chat = await open(() => {
        const digger = subAgentTool('dig', {
          description: 'Digs',
          model: small.make(),
          tools: [look],
          maxSteps: 3,
          background: true,
        });
        return agents(main, {
          tools: [digger, toolSearch({ tools: [digger] }), wait],
          afterTool: ({ toolName, input }, result) => {
            seen.push(`${toolName} ${JSON.stringify(input)}`);
            return toolName === 'dig' ? { ...result, output: `<${result.output}>` } : undefined;
          },
        });
      });
      await chat.send(hi);
      await chat.quiet();

      await expectWhole(chat, main);
      expect(small.refused()).toEqual([]);
      const calls = callsOn(await chat.page());
      expect(calls.map(({ background }) => background)).toEqual(['failed', 'done', undefined]);
      expect(calls[1]?.output).toBe('<more>');
      outputs.add(String(calls[0]?.output));
      expect(await chat.of(TaskFinished)).toHaveLength(2);
      expect(await chat.tasksOf('dig')).toBe(2);
      expect(seen).toContain('dig {"task":"Find it"}');
      expect(seen).toContain('dig {"task":"Find more"}');
      expect(seen.filter((call) => /^dig (?!{"task":"Find (it|more)"})/.test(call))).toEqual([]);
    });
    expect([...outputs]).toEqual([
      '<It stopped after 3 steps; this is what it had: Step 0.\n\nStep 1.>',
    ]);
  }, 60_000);
});

test('a decision that comes while a task is told of counts, whenever the process is killed', async () => {
  await killedAtEachCall(async (open) => {
    const main = models(({ messages }) => {
      if (messages.length === 1) return { toolCalls: [dig('Find it'), { toolName: 'pay' }] };
      const all = JSON.stringify(messages);
      return `${all.includes('A note of the app')} ${all.includes('"output":"paid"')}`;
    });
    const small = models(() => ({ text: '42', waitFor: moment() }));
    const chat = await open(() =>
      agents(main, {
        tools: [
          subAgentTool('dig', { description: 'Digs', model: small.make(), background: true }),
          Tool.of({ name: 'pay', description: 'Pays' })
            .needsApproval()
            .rerunAfterCrash(true)
            .define(() => 'paid'),
        ],
        // The run that tells of the task is at work by the time that the user decides.
        afterTool: async ({ toolName }) => {
          if (toolName === 'dig') await moment();
        },
      }),
    );
    await chat.send(hi);
    await moment();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { toolCallId } = callsOn(await chat.page()).find(
      ({ toolName }) => toolName === 'pay',
    ) as ChatToolPart;
    const run = await chat.send(ApprovalDecided.make({ toolCallId, approved: true }), 'steer');
    expect(run?.outcome.status).toBe('completed');
    await chat.quiet();

    await expectWhole(chat, main);
    expect(callsOn(await chat.page())).toMatchObject([
      { background: 'done', output: '42' },
      { state: 'done', output: 'paid' },
    ]);
    expect(chat.live().at(-1)?.parts.at(-1)).toMatchObject({ text: 'true true' });
  });
}, 60_000);

test('a sub-agent that stops early says what it had, also when it was at work twice', async () => {
  const outputs = new Set<unknown>();
  await killedAtEachCall(async (open) => {
    const main = models((_, step) =>
      step === 0 ? { toolCalls: [dig('Find it')] } : 'It is over.',
    );
    const small = models((_, step) => ({ ...(step === 0 && { text: 'Step 0.' }), ...looks }));
    const look = Tool.of({ name: 'look', description: 'Looks' }).define(() => 'nothing');
    const chat = await open(() =>
      agents(main, {
        tools: [
          subAgentTool('dig', {
            description: 'Digs',
            model: small.make(),
            tools: [look],
            maxSteps: 2,
          }),
        ],
      }),
    );
    await chat.send(hi);
    await expectWhole(chat, main);
    expect(await chat.tasksOf('dig')).toBe(1);
    for (const { output } of callsOn(await chat.page())) outputs.add(output);
  });
  expect([...outputs]).toEqual(['It stopped after 2 steps; this is what it had: Step 0.']);
}, 60_000);
