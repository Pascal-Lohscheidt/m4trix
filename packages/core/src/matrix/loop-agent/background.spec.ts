import { describe, expect, test, vi } from 'vitest';
import type { ChildEndedPayload } from '../agent-network/run-lifecycle.js';
import { AssistantMessage, AssistantStep } from '../chat/events.js';
import type { AnyToolDefinition, BoundTool } from '../tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { type BackgroundTool, backgroundToolsOf, beginnerOf } from './background.js';
import { strictModel } from './strict-model.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';

const description = 'Looks into a question';
const model = strictModel([]);
const research = subAgentTool('research', { description, model, background: true });

/**
 * The tool as an agent has it, with the runs that it has begun. `earlier`: the one that it had begun
 * in a process that is gone.
 */
const boundOf = (tool: AnyToolDefinition, earlier?: string) => {
  const begun: string[] = [];
  const start = vi.fn(async (_event: unknown, options?: { readonly runId?: string }) => {
    begun.push(options?.runId as string);
    return { runId: earlier ?? options?.runId } as never;
  });
  return { bound: tool.bind({ layers: {} as never, start }) as BoundTool, begun, start };
};
const tools = backgroundToolsOf([research]);
const about = tools.get('chat.task.research') as BackgroundTool;

const ended = (runId: string, more: Partial<ChildEndedPayload> = {}): ChildEndedPayload => ({
  runId,
  contextId: 'c',
  event: 'chat.task.research',
  agentId: 'support',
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
  /** What the store has of the run of a task, if anything. */
  type Events = Awaited<ReturnType<Parameters<BackgroundTool['resultOf']>[1]>>;
  const resultOf = (runId: string, more: Partial<ChildEndedPayload>, events: Events = []) =>
    about.resultOf(ended(runId, more), async () => events);
  const errorOf = async (...args: Parameters<typeof resultOf>) => {
    const { result } = await resultOf(...args);
    return result.ok ? undefined : result.error.message;
  };
  const { payload: answer, ...named } = answers('Found.').result;
  const inStore: Events = [
    { name: about.begunWith, payload: { text: 'Whales?' } },
    { name: AssistantStep.name, payload: { message: { role: 'assistant', content: 'Looking.' } } },
    { name: AssistantMessage.name, payload: answer },
  ];

  test('is its answer, or why there is none', async () => {
    expect(await resultOf('r', answers('Found.'))).toMatchObject({
      result: { ok: true, output: 'Found.' },
    });
    expect(await errorOf('r', answers(' '))).toBe('It stopped without an answer');
    expect(await errorOf('r', {})).toBe('It stopped without an answer');
    expect(await errorOf('r', { result: named })).toBe(
      'It is done, but its answer is not there any more.',
    );
    expect(await errorOf('r', { status: 'failed' })).toBe(
      'It stopped because of an error, without an answer',
    );
  });

  test('is what the store has of a task that this process does not know', async () => {
    expect(await resultOf('r', { result: named }, inStore)).toEqual({
      input: { task: 'Whales?' },
      result: { ok: true, output: 'Found.' },
    });
    expect(await errorOf('r', { status: 'failed' }, inStore.slice(0, 2))).toBe(
      'It stopped because of an error; this is what it had: Looking.',
    );
    const down = async () => {
      throw new Error('the store is down');
    };
    await expect(about.resultOf(ended('r', { result: named }), down)).rejects.toThrow('is down');
  });

  test('is what the store has when another process has gone on with the task', async () => {
    const { bound, begun } = boundOf(research);
    await (beginnerOf(bound, tools, 'chat') as BoundTool).execute({ task: 'Here' });
    expect(await resultOf(begun[0] as string, { result: named }, inStore)).toEqual({
      input: { task: 'Whales?' },
      result: { ok: true, output: 'Found.' },
    });
  });

  test('is not known here when the run was begun before a crash', async () => {
    const { bound, begun } = boundOf(research, 'earlier');
    await (beginnerOf(bound, tools, 'chat') as BoundTool).execute({ task: 'Here' });
    for (const id of ['earlier', begun[0] as string]) {
      expect((await resultOf(id, answers('Found.'), inStore)).input).toEqual({ task: 'Whales?' });
    }
  });

  test('is known without the store for the newest thousand', async () => {
    const { bound, begun } = boundOf(research);
    const begin = beginnerOf(bound, tools, 'chat') as BoundTool;
    for (let nr = 0; nr <= 1_000; nr++) await begin.execute({ task: `${nr}` });
    const inputOf = async (nr: number) =>
      (await resultOf(begun[nr] as string, answers('Found.'), inStore)).input;

    expect(await inputOf(0)).toEqual({ task: 'Whales?' });
    expect(await inputOf(1)).toEqual({ task: '1' });
    expect(await inputOf(1_000)).toEqual({ task: '1000' });
    about.forget(ended(begun[1_000] as string));
    expect(await inputOf(1_000)).toEqual({ task: 'Whales?' });
  });
});
