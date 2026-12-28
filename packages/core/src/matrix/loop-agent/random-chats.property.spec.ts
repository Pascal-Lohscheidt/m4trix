/**
 * Whole chats of a loop agent, with everything that can happen in one: tools that fail, calls that
 * are wrong, approvals in any order, a model that breaks off, runs that are cancelled, and far more
 * text than fits. Deterministic apart from when a cancel arrives: fixed seeds of a fixed generator.
 */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { ApprovalDecided, UserMessage } from '../chat/events.js';
import { generator } from '../chat/random-history.spec-helper.js';
import { approxTokenCount } from '../context/view.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import { strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const BUDGET = 2_000;

const readTool = Tool.of({ name: 'read', description: 'Reads' })
  .input(S.Struct({ length: S.Number }))
  .output(S.Struct({ page: S.String }))
  .define(({ input }) => ({ page: 'x'.repeat(input.length) }));
const failTool = Tool.of({ name: 'fail', description: 'Fails' })
  .input(S.Struct({}))
  .output(S.String)
  .define(() => {
    throw new Error('out of order');
  });
const askTool = Tool.of({ name: 'ask', description: 'Asks first' })
  .input(S.Struct({}))
  .output(S.String)
  .needsApproval()
  .define(() => 'allowed');

/** A chat of `turns` things a user does, one after the other, and all requests it led to. */
async function randomChat(
  seed: number,
  turns: number,
  hasSummaries: boolean,
): Promise<ModelRequest[]> {
  const random = generator(seed);
  const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
  const requests: ModelRequest[] = [];
  const refused: unknown[] = [];
  let calledTools = 0;

  /** By the count of half of the providers, a text takes more tokens than we think. */
  const usageOf = (request: ModelRequest) =>
    seed % 4 < 2
      ? { usage: { inputTokens: Math.ceil(sizeOf(request) * 1.3), outputTokens: 9 } }
      : {};
  const turn = (): Exclude<ScriptedTurn, string> => {
    if (random() < 0.05) return { text: 'Well', error: new Error('model is down') };
    if (random() < 0.05) return { text: 'Once upon a', finishReason: 'length' };
    if (random() < 0.4) return { reasoning: 'Hm.', text: pick(['Done.', '', 'x'.repeat(300)]) };
    const calls = Array.from({ length: pick([1, 1, 2, 3]) }, () => ({
      toolCallId: `call_${++calledTools}`,
      ...pick<{ toolName: string; input: unknown }>([
        { toolName: 'read', input: { length: Math.floor(random() * 3_000) } },
        { toolName: 'read', input: { length: 'long' } },
        { toolName: 'fail', input: {} },
        { toolName: 'nobody', input: {} },
        { toolName: 'ask', input: {} },
      ]),
    }));
    return { text: pick(['Let me see.', '']), toolCalls: calls };
  };
  const model: ChatModel = {
    id: 'scripted',
    async *stream(request, options) {
      requests.push(request);
      try {
        yield* strictModel([{ ...usageOf(request), ...turn() }]).stream(request, options);
      } catch (error) {
        if ((error as { status?: number }).status === 400) refused.push(error);
        throw error;
      }
    },
  };
  const agent = LoopAgent.of('support', {
    model,
    tools: [readTool, failTool, askTool],
    system: 'Be kind.',
    maxSteps: 6,
    contextTokens: BUDGET,
    summaryModel: {
      id: 'small',
      stream: (request) =>
        strictModel([hasSummaries || random() < 0.7 ? 'Short.' : '']).stream(request),
    },
    retry: { attempts: 1 },
  });
  const chat = await open(LoopAgent.network(agent));

  for (let n = 1; n <= turns; n++) {
    const waiting = Object.values(chat.calls()).filter(
      ({ state }) => state === 'awaiting-approval',
    );
    const isDecision = waiting.length > 0 && random() < 0.8;
    const event = isDecision
      ? ApprovalDecided.make({ toolCallId: pick(waiting).toolCallId, approved: random() < 0.7 })
      : UserMessage.make({ text: `Message ${n}. ${'y'.repeat(Math.floor(random() * 400))}` });
    const run = chat.start(event);
    if (random() < 0.1) await run.cancel();
    await run.ended;
    // The same live and loaded again: `messages` checks that.
    chat.messages();
  }
  expect({ seed, refused }).toEqual({ seed, refused: [] });
  return requests;
}

const sizeOf = ({ system, tools, messages }: ModelRequest): number =>
  approxTokenCount([system, tools, messages]);

/** The texts, calls and results of a request, one after the other. */
const partsOf = ({ system, tools, messages }: ModelRequest): string[] => [
  JSON.stringify([system, tools]),
  ...messages.flatMap(({ role, content }) =>
    (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map((part) =>
      JSON.stringify([role, part]),
    ),
  ),
];

const isStartOf = (before: string[], now: string[]): boolean =>
  before.every((part, index) => part === now[index]);

const outputsIn = ({ messages }: ModelRequest): Map<string, number> =>
  new Map(
    messages.flatMap((message) =>
      message.role === 'tool'
        ? message.content.map(
            (result) => [result.toolCallId, JSON.stringify(result).length] as const,
          )
        : [],
    ),
  );

describe('any chat of a loop agent', () => {
  test('goes on, fits, and its requests start alike from one large cut to the next', async () => {
    let cuts = 0;
    let steps = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const hasSummaries = seed % 2 === 0;
      const requests = await randomChat(seed, 25, hasSummaries);
      const shortest = new Map<string, number>();
      const gone = new Set<string>();
      requests.forEach((request, index) => {
        const size = sizeOf(request);
        const before = requests[index - 1];
        const isCut = before !== undefined && !isStartOf(partsOf(before), partsOf(request));
        // Without a summary the next request has to try for one again.
        if (hasSummaries) steps += 1;
        if (hasSummaries && isCut) cuts += 1;
        // A cut makes room for more than the next step. Our count is off by the commas.
        expect({
          seed,
          index,
          isCut,
          size: size <= BUDGET * (isCut ? 0.85 : 1.01) || size,
        }).toEqual({
          seed,
          index,
          isCut,
          size: true,
        });

        // What was shortened stays short, and what was left out never comes back.
        const outputs = outputsIn(request);
        for (const [id, length] of outputs) {
          if (hasSummaries) expect(gone.has(id)).toBe(false);
          expect(length).toBeLessThanOrEqual(shortest.get(id) ?? Number.POSITIVE_INFINITY);
          shortest.set(id, length);
        }
        for (const id of shortest.keys()) if (!outputs.has(id)) gone.add(id);
      });
    }
    expect(cuts).toBeGreaterThan(20);
    expect(cuts).toBeLessThan(steps / 5);
  }, 60_000);
});
