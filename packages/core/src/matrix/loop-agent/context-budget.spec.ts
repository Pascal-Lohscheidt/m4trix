import { describe, expect, test } from 'vitest';
import { call, conversationOf, historyOf, inRun, says } from '../chat/chat-history.spec-helper.js';
import type { ConversationState } from '../chat/conversation.js';
import { AssistantMessage, AssistantStep, ToolFinished, UserMessage } from '../chat/events.js';
import type { RenderedMessage } from '../chat/model-messages.js';
import { roomFor, shrink, withCappedOutputs } from './context-budget.js';

const user = (text: string) => UserMessage.make({ text });
const step = (id: string, output: unknown, ...others: string[]) => [
  AssistantStep.make({
    messageId: id,
    message: says('', ...[id, ...others].map((callId) => call(callId))),
    tokens: 1_000,
  }),
  ToolFinished.make({ toolCallId: id, toolName: 'refund', output }),
];
const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });

const outputsOf = ({ segments }: Pick<ConversationState, 'segments'>): unknown[] =>
  segments.flatMap(({ data }) =>
    data.kind === 'step' ? data.results.map(({ output }) => output) : [],
  );
const ids = (segments: ConversationState['segments']) => segments.map(({ id }) => id);

describe('roomFor', () => {
  const message = (text: string, tokens?: number): RenderedMessage => ({
    message: { role: 'user', content: text },
    ...(tokens === undefined ? {} : { tokens }),
  });

  test('says nothing while a request fits', () => {
    expect(roomFor(100, 'x'.repeat(40), [message('x'.repeat(200))])).toBeUndefined();
    expect(roomFor(Number.POSITIVE_INFINITY, '', [message('x'.repeat(9_999))])).toBeUndefined();
  });

  test('is what the fixed part leaves, but never less than a quarter', () => {
    const messages = [message('x'.repeat(400))];
    // 38 characters and the quotes around them: 10 tokens.
    expect(roomFor(100, 'x'.repeat(38), messages)).toBe(90);
    expect(roomFor(100, 'x'.repeat(4_000), messages)).toBe(25);
  });

  test('believes what the provider counted, and estimates what came after it', () => {
    const counted = [message('x'.repeat(200)), message('ok', 60)];
    expect(roomFor(100, '', [...counted, message('x'.repeat(100))])).toBeUndefined();
    expect(roomFor(80, '', [...counted, message('x'.repeat(100))])).toBeGreaterThan(0);
    // The estimate says 1,000; the provider says it was four times that, so each token counts four.
    const dense = [message('x'.repeat(4_000), 4_000), message('x'.repeat(4_000))];
    const room = roomFor(6_000, '', dense) ?? 0;
    expect(room).toBeGreaterThan(1_500);
    expect(room).toBeLessThan(1_600);
  });

  test('counts the summary too', () => {
    const messages = [message('x'.repeat(200))];
    expect(roomFor(100, '', messages)).toBeUndefined();
    expect(roomFor(100, '', messages, 'x'.repeat(200))).toBeDefined();
  });

  test('counts a file by itself, not by its bytes', () => {
    const image: RenderedMessage = {
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'What is it?' },
          { type: 'file', data: 'x'.repeat(4_000_000), mediaType: 'image/png' },
        ],
      },
    };
    expect(roomFor(2_000, '', [image])).toBeUndefined();
    expect(roomFor(1_000, '', [image])).toBeDefined();
  });
});

describe('withCappedOutputs', () => {
  test('gives one output a quarter of the budget, and says what is missing', () => {
    const conversation = conversationOf(
      historyOf(inRun('r1', user('Hi'), ...step('a', 'x'.repeat(500)), ...step('b', 'short'))),
    );

    const [long, short] = outputsOf(withCappedOutputs(conversation, 100)) as string[];
    expect(long).toBe(
      `${'x'.repeat(100)}\n[The first 100 of 500 characters. The rest was left out.]`,
    );
    expect(short).toBe('short');
    expect(withCappedOutputs(conversation, 1_000)).toEqual(conversation);
    expect(withCappedOutputs(conversation, Number.POSITIVE_INFINITY)).toBe(conversation);
    // An agent of your own may have stored a result without an output.
    const nothing = conversationOf(historyOf(inRun('r1', user('Hi'), ...step('a', undefined))));
    expect(withCappedOutputs(nothing, 100)).toEqual(nothing);
  });

  test('gives all outputs of a step half of it, and cuts JSON as text', () => {
    const rows = Array.from({ length: 50 }, (_, n) => ({ n }));
    const conversation = conversationOf(
      historyOf(inRun('r1', user('Hi'), ...step('a', rows, 'b', 'c', 'd', 'e', 'f', 'g', 'h'))),
    );

    const [output] = outputsOf(withCappedOutputs(conversation, 100)) as string[];
    expect(output).toMatch(/^\[\{"n":0\},\{"n":1\},\{"n":2\},\n\[The first 25 of \d+ characters/);
  });
});

describe('shrink', () => {
  const trigger = { eventId: 'e1', runId: 'r1' };
  const many = (count: number, size: number) =>
    Array.from({ length: count }, (_, n) => step(`s${n + 1}`, 'x'.repeat(size))).flat();

  test('first shortens tool outputs, those of the newest segments left out', () => {
    const state = conversationOf(historyOf(inRun('r1', user('Hi'), ...many(6, 2_000))));
    const shrunk = shrink(state, { budget: 10_000, room: 3_400, trigger });

    expect(shrunk?.older).toEqual([]);
    const lengths = (outputsOf(shrunk ?? state) as string[]).map((text) => text.length);
    expect(lengths.slice(3)).toEqual([2_000, 2_000, 2_000]);
    expect(Math.max(...lengths.slice(0, 3))).toBeLessThan(500);
    // What the provider counted was the size before.
    expect(state.segments[1]?.data).toHaveProperty('tokens');
    expect(shrunk?.segments[1]?.data).not.toHaveProperty('tokens');
  });

  test('then keeps the newest half, and the message of the user', () => {
    const state = conversationOf(
      historyOf(
        inRun('r0', user('Before'), answer('m0', 'Yes.')),
        inRun('r1', user('Hi'), ...many(6, 2_000)),
      ),
    );
    const shrunk = shrink(state, {
      budget: 10_000,
      room: 2_600,
      trigger: { eventId: 'e3', runId: 'r1' },
    });

    expect(ids(shrunk?.segments ?? [])).toEqual(['e3', 's5', 's6']);
    expect(ids(shrunk?.older ?? [])).toEqual(['e1', 'm0', 's1', 's2', 's3', 's4']);
    // A summary is written from more than what the model still got to see.
    expect((outputsOf({ segments: shrunk?.older ?? [] }) as string[])[0]).toHaveLength(2_000);
  });

  test('gives up a user message that takes too much, but not before there is more of its turn', () => {
    const long = user('x'.repeat(8_000));
    const state = conversationOf(historyOf(inRun('r1', long, ...many(3, 1_000))));
    expect(ids(shrink(state, { budget: 10_000, room: 2_000, trigger })?.segments ?? [])).toEqual([
      's1',
      's2',
      's3',
    ]);
    // Another run is waiting for its answer: what it needs is not for this one to take away.
    const others = historyOf(
      inRun('r1', long),
      inRun('r2', user('Me too')),
      inRun('r1', ...many(3, 1_000)),
    );
    const { segments = [] } =
      shrink(conversationOf(others), { budget: 10_000, room: 600, trigger }) ?? {};
    expect(ids(segments)).toEqual(['e2', 's3']);

    const both = conversationOf(historyOf(inRun('r0', user('Before')), inRun('r1', long)));
    const own = { eventId: 'e2', runId: 'r1' };
    expect(ids(shrink(both, { budget: 10_000, room: 1_000, trigger: own })?.older ?? [])).toEqual([
      'e1',
    ]);
    const other = conversationOf(historyOf(inRun('r1', long), inRun('r2', user('Me too'))));
    expect(shrink(other, { budget: 10_000, room: 1_000, trigger })).toBeUndefined();
  });

  test('counts a file like a picture, however many bytes it has', () => {
    const files = [{ data: 'x'.repeat(400_000), mediaType: 'image/png' }];
    const picture = UserMessage.make({ text: 'Look', files });
    const state = conversationOf(historyOf(inRun('r1', picture, ...many(6, 2_000))));

    const { segments = [], older } = shrink(state, { budget: 10_000, room: 6_000, trigger }) ?? {};
    expect(older).toEqual([]);
    expect(segments).toHaveLength(7);
  });

  test('has nothing to offer for a conversation of one segment', () => {
    const state = conversationOf(historyOf(inRun('r1', user('x'.repeat(8_000)))));

    expect(shrink(state, { budget: 1_000, room: 500, trigger })).toBeUndefined();
  });

  test('counts the summary there is, and shortens at least when it cannot summarize', () => {
    const { segments } = conversationOf(historyOf(inRun('r1', user('Hi'), ...many(5, 2_000))));
    const withSummary = { summary: 'x'.repeat(8_000), segments };

    expect(shrink({ segments }, { budget: 9_000, room: 3_000, trigger })?.older).toEqual([]);
    expect(shrink(withSummary, { budget: 9_000, room: 3_000, trigger })?.older).not.toEqual([]);
  });
});
