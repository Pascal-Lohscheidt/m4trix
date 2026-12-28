import { describe, expect, test, vi } from 'vitest';
import type { ChildEndedPayload } from '../agent-network/run-lifecycle.js';
import { AssistantMessage } from '../chat/events.js';
import type { AnyToolDefinition, BoundTool } from '../tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { type BackgroundTool, backgroundToolsOf, beginnerOf } from './background.js';
import { strictModel } from './strict-model.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';

const description = 'Looks into a question';
const model = strictModel([]);
const research = subAgentTool('research', { description, model, background: true });

/** The tool as an agent has it, with the runs that it has begun. */
const boundOf = (tool: AnyToolDefinition) => {
  const begun: string[] = [];
  const start = vi.fn(async (_event: unknown, options?: { readonly runId?: string }) => {
    begun.push(options?.runId as string);
    return {} as never;
  });
  return { bound: tool.bind({ layers: {} as never, start }) as BoundTool, begun, start };
};
const tools = backgroundToolsOf([research]);
const about = tools.get('chat.task.research') as BackgroundTool;

const ended = (runId: string, more: Partial<ChildEndedPayload> = {}): ChildEndedPayload => ({
  runId,
  contextId: 'c',
  event: 'chat.task.research',
  agent: 'support',
  detached: true,
  toolCallId: 'a',
  status: 'completed',
  ...more,
});
const answers = (text: string) => ({
  result: {
    name: AssistantMessage.name,
    meta: { eventId: 'e' },
    payload: { messageId: 'm', text, message: { role: 'assistant', content: text } },
  },
});

describe('the tool that begins a task', () => {
  test('is there for an agent that hears of the end, in a chat', () => {
    const { bound } = boundOf(research);
    expect(beginnerOf(bound, tools, 'chat')).toBeDefined();
    expect(beginnerOf(bound, new Map(), 'chat')).toBeUndefined();
    expect(beginnerOf(bound, tools, 'chat/m4trix:child/call/1')).toBeUndefined();
    const waiting = subAgentTool('waits', { description, model });
    expect(beginnerOf(boundOf(waiting).bound, tools, 'chat')).toBeUndefined();
    expect(backgroundToolsOf([waiting, toolSearch({ tools: [research] })])).toEqual(tools);
  });

  test('begins a detached run with the limits of the task, and says so', async () => {
    const limited = subAgentTool('limited', { description, model, background: true, maxTokens: 9 });
    const { bound, start } = boundOf(limited);
    const begin = beginnerOf(bound, backgroundToolsOf([limited]), 'chat') as BoundTool;

    expect(await begin.execute({ task: 'Whales?' })).toMatch(/^This has begun and goes on/);
    expect(start.mock.calls[0]?.slice(0, 2)).toMatchObject([
      { name: 'chat.task.limited', payload: { text: 'Whales?' } },
      { detached: true, maxTokens: 9, until: { name: AssistantMessage.name } },
    ]);
  });

  test('fails when the run does not begin', async () => {
    const start = async () => {
      throw new Error('too many runs');
    };
    const bound = research.bind({ layers: {} as never, start }) as BoundTool;
    const begin = beginnerOf(bound, tools, 'chat') as BoundTool;
    expect(await begin.executeForModel({ task: 'Whales?' })).toMatchObject({
      ok: false,
      error: { message: 'too many runs' },
    });
  });
});

describe('what came of a task', () => {
  test('is its answer, or why there is none', () => {
    expect(about.resultOf(ended('r', answers('Found.')))).toMatchObject({
      result: { ok: true, output: 'Found.' },
    });
    const errorOf = (more: Partial<ChildEndedPayload>) => {
      const { result } = about.resultOf(ended('r', more));
      return result.ok ? undefined : result.error.message;
    };
    expect(errorOf(answers(' '))).toBe('It stopped without an answer');
    expect(errorOf({})).toBe('It stopped without an answer');
    const { payload: _, ...named } = answers('Found.').result;
    expect(errorOf({ result: named })).toMatch('its answer got lost');
    expect(errorOf({ status: 'failed' })).toBe('It stopped because of an error, without an answer');
  });

  test('comes with its input, for the newest thousand', async () => {
    const { bound, begun } = boundOf(research);
    const begin = beginnerOf(bound, tools, 'chat') as BoundTool;
    for (let nr = 0; nr <= 1_000; nr++) await begin.execute({ task: `${nr}` });
    const inputOf = (nr: number) =>
      about.resultOf(ended(begun[nr] as string, answers('Found.'))).input;

    expect(inputOf(0)).toBeUndefined();
    expect(inputOf(1)).toEqual({ task: '1' });
    expect(inputOf(1_000)).toEqual({ task: '1000' });
    about.forget(ended(begun[1_000] as string));
    expect(inputOf(1_000)).toBeUndefined();
  });
});
