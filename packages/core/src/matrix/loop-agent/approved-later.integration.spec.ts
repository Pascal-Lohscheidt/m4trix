import { Effect, Redacted, Schema as S, SchemaTransformation } from 'effect';
import { afterEach, describe, expect, test } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  UserMessage,
} from '../chat/events.js';
import { type AnyToolDefinition, Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';

/** A decision comes when the app is another version of the one that asked. */

const open = chats(afterEach);
const allows = (toolCallId: string) => ApprovalDecided.make({ toolCallId, approved: true });

const ran: unknown[] = [];
afterEach(() => {
  ran.length = 0;
});
const refundWith = <A, I>(input: S.Codec<A, I>) =>
  Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(input)
    .output(S.String)
    .needsApproval()
    .define(({ input }) => {
      ran.push(input);
      return 'refunded';
    });
const look = Tool.of({ name: 'look', description: 'Looks something up' })
  .input(S.Struct({}))
  .output(S.String)
  .define(() => 'found');
const inEuros = S.Struct({ amount: S.Number });
const refunds = (input: unknown, toolCallId = 'r1') => ({ toolName: 'refund', input, toolCallId });

type Tools = ReadonlyArray<AnyToolDefinition>;

/** The question in one version of the app, and the yes to it in the next one. */
async function acrossVersions(before: Tools, after: Tools, ...turns: ScriptedTurn[]) {
  const store = createInMemoryNetworkStore();
  const model = strictModel(turns);
  const start = (tools: Tools) =>
    open(LoopAgent.network(LoopAgent.of('support', { model, tools }), { store }));
  const old = await start(before);
  const asked = await old.send(UserMessage.make({ text: 'Refund me' }));
  const shown = asked.of(ApprovalRequested).flatMap(({ calls }) => calls);
  await old.close();
  const now = await start(after);
  const run = await now.send(allows(shown[0]?.toolCallId as string));
  return { model, shown, now, run };
}

describe('a yes that comes when the app has a new version', () => {
  test('does not run a tool that is gone, and says so', async () => {
    const { model, shown, run } = await acrossVersions(
      [refundWith(inEuros)],
      [look],
      { toolCalls: [refunds({ amount: 10 })] },
      'Sorry.',
    );
    expect(shown).toMatchObject([{ toolName: 'refund', input: { amount: 10 } }]);
    expect(ran).toEqual([]);
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Sorry.' }]);
    expect(resultsIn(model.requests[1])).toEqual({
      r1:
        'This call was approved, but it was not run: there is no tool "refund" any more. ' +
        'Your tools are: look.',
    });
  });

  test.each([
    [
      'needs more',
      S.Struct({ amount: S.Number, currency: S.String }),
      { amount: 10, currency: '€' },
    ],
    [
      'fills in what nobody has seen',
      S.Struct({
        amount: S.Number,
        currency: S.String.pipe(S.withDecodingDefaultType(Effect.succeed('USD'))),
      }),
      { amount: 10, currency: 'EUR' },
    ],
    ['takes less', S.Struct({ order: S.optional(S.String) }), { order: '42' }],
    ['takes something else', S.Struct({ amount: S.String }), { amount: 'ten' }],
  ])('does not run a tool that now %s, and asks again', async (_, changed, better) => {
    const {
      model,
      run,
      now: chat,
    } = await acrossVersions(
      [refundWith(inEuros)],
      [refundWith(changed as S.Codec<unknown>)],
      { toolCalls: [refunds({ amount: 10 })] },
      { toolCalls: [refunds(better, 'r2')] },
      'Done.',
    );
    expect(ran).toEqual([]);
    expect(resultsIn(model.requests[1])).toEqual({
      r1:
        'This call was approved, but it was not run: the tool "refund" has changed since, and would ' +
        'not get the input that the user has seen. Call it again, and they are asked about that.',
    });
    const [again] = run.of(ApprovalRequested).flatMap(({ calls }) => calls);
    expect(again?.input).toEqual(better);
    await chat.send(allows(again?.toolCallId as string));
    expect(ran).toEqual([better]);
  });

  test('runs a tool that takes the same, and more if one likes', async () => {
    const changed = S.Struct({ note: S.optional(S.String), amount: S.Number });
    const { run } = await acrossVersions(
      [refundWith(inEuros)],
      [refundWith(changed), look],
      { toolCalls: [refunds({ amount: 10 })] },
      'Done.',
    );
    expect(ran).toEqual([{ amount: 10 }]);
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Done.' }]);
  });
});

describe('what a person is asked about', () => {
  const twice = S.String.pipe(
    S.decodeTo(
      S.String,
      SchemaTransformation.transform({ decode: (text) => `${text}!`, encode: (text) => text }),
    ),
  );
  test.each([
    [
      'without what the tool does not take',
      inEuros,
      { amount: 10, to: 'my other account' },
      { amount: 10 },
      { amount: 10 },
    ],
    [
      'with what the tool adds',
      S.Struct({
        amount: S.Number,
        currency: S.String.pipe(S.withDecodingDefaultType(Effect.succeed('EUR'))),
      }),
      { amount: 10 },
      { amount: 10, currency: 'EUR' },
      { amount: 10, currency: 'EUR' },
    ],
    [
      'as JSON, of which the tool gets the value',
      S.Struct({ on: S.Date }),
      { on: '2026-12-28T00:00:00.000Z' },
      { on: '2026-12-28T00:00:00.000Z' },
      { on: new Date('2026-12-28') },
    ],
    [
      'as the model wrote it, when what the tool gets cannot be written the same way',
      S.Struct({ text: twice }),
      { text: 'Hi' },
      { text: 'Hi' },
      { text: 'Hi!' },
    ],
    [
      'as the model wrote it, when the tool takes it for a secret',
      S.Struct({ code: S.Redacted(S.String) }),
      { code: '1234' },
      { code: '1234' },
      { code: Redacted.make('1234') },
    ],
  ])('is what the tool runs with: %s', async (_, schema, wrote, isShown, runsWith) => {
    const tools = [refundWith(schema as S.Codec<unknown>)];
    const { shown } = await acrossVersions(tools, tools, { toolCalls: [refunds(wrote)] }, 'Done.');
    expect(shown).toMatchObject([{ input: isShown }]);
    expect(shown[0]?.input).toEqual(isShown);
    expect(ran).toEqual([runsWith]);
  });
});
