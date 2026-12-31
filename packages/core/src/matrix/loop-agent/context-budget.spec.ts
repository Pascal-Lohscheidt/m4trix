import { describe, expect, test } from 'vitest';
import {
  call,
  conversationOf,
  historyOf,
  inRun,
  says,
  type Unbound,
} from '../chat/chat-history.spec-helper.js';
import type { ConversationEntry, ConversationState } from '../chat/conversation.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  TaskFinished,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import type { RenderedMessage } from '../chat/model-messages.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { type Room, roomFor, shrink, withCappedOutputs } from './context-budget.js';
import { type Turn, turnOf } from './next-step.js';

const user = (text: string) => UserMessage.make({ text });
const step = (id: string, output: unknown, ...others: string[]) => {
  const { role, content } = says('', ...[id, ...others].map((callId) => call(callId)));
  const thought = { type: 'reasoning', text: 'Hm.' } as const;
  return [
    AssistantStep.make({
      messageId: id,
      message: { role, content: [thought, ...(content as [])] },
      tokens: 1_000,
    }),
    ToolFinished.make({ toolCallId: id, toolName: 'refund', output }),
  ];
};
const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });

const picture = { type: 'file', mediaType: 'image/png', data: 'x'.repeat(4_000_000) } as const;
/** A step whose tool has shown the model a picture, and `text` with it. */
const shows = (id: string, text: string, output: unknown = 'ok') => {
  const [called, finished] = step(id, output) as [Unbound, ReturnType<typeof ToolFinished.make>];
  const content = [{ type: 'text' as const, text }, picture];
  return [called, ToolFinished.make({ ...finished.payload, content })];
};
const contentsOf = ({ segments }: Pick<ConversationState, 'segments'>) =>
  segments.flatMap(({ data }) => (data.kind === 'step' ? data.results : [])).map((r) => r.content);

const outputsOf = ({ segments }: Pick<ConversationState, 'segments'>): unknown[] =>
  segments.flatMap(({ data }) =>
    data.kind === 'step'
      ? data.results.map(({ output }) => output)
      : data.kind === 'task'
        ? [data.output]
        : [],
  );
const ids = (segments: ConversationState['segments'] = []) => segments.map(({ id }) => id);

/** What a conversation holds of an event. */
const entry = (event: Parameters<typeof inRun>[1]): ConversationEntry[] =>
  conversationOf(historyOf(inRun('r1', event))).segments.map(({ data }) => data);

describe('roomFor', () => {
  const message = (text: string, tokens?: number): RenderedMessage => ({
    message: { role: 'user', content: text },
    ...(tokens === undefined ? {} : { tokens }),
  });

  test('says nothing while a request fits', () => {
    expect(roomFor(100, 'x'.repeat(40), [message('x'.repeat(200))])).toBeUndefined();
    expect(roomFor(Number.POSITIVE_INFINITY, '', [message('x'.repeat(9_999))])).toBeUndefined();
  });

  test('is what the fixed part leaves of the budget', () => {
    const messages = [message('x'.repeat(400))];
    // 38 characters and the quotes around them: 10 tokens.
    expect(roomFor(100, 'x'.repeat(38), messages)).toMatchObject({ tokens: 90 });
  });

  test('is a quarter of the budget at least, however long the system prompt is', () => {
    const system = 'x'.repeat(4_000);
    expect(roomFor(100, system, [message('x'.repeat(400))])).toMatchObject({ tokens: 25 });
    // So not every request of such an agent is over it.
    expect(roomFor(100, system, [message('x'.repeat(40))])).toBeUndefined();
  });

  test('has a message that is larger than the budget in it, and a quarter for what follows', () => {
    const asked = entry(user('x'.repeat(4_000)));
    const long = message('x'.repeat(4_000));
    expect(roomFor(1_000, '', [long, message('x'.repeat(800))], asked)).toBeUndefined();
    const { tokens = 0 } = roomFor(1_000, '', [long, message('x'.repeat(2_000))], asked) ?? {};
    expect(tokens).toBeGreaterThan(1_250);
    expect(tokens).toBeLessThan(1_300);
    // Nor when it is one of two that the turn is about.
    const both = [...asked, ...entry(user('And?'))];
    expect(roomFor(1_000, '', [long, message('And?')], both)).toBeUndefined();
    // Not when the turn is about another one.
    expect(roomFor(1_000, '', [long, message('And?')], entry(user('And?')))).toBeDefined();
  });

  test('believes what the provider counted, and estimates what came after it', () => {
    const counted = [message('x'.repeat(200)), message('ok', 60)];
    expect(roomFor(100, '', [...counted, message('x'.repeat(100))])).toBeUndefined();
    expect(roomFor(80, '', [...counted, message('x'.repeat(100))])).toBeDefined();
    // The estimate says 1,000; the provider says it was four times that, so each token counts four.
    const dense = [message('x'.repeat(4_000), 4_000), message('x'.repeat(4_000))];
    const room = roomFor(6_000, 'x'.repeat(38), dense);
    expect(room?.scale).toBeCloseTo(3.9, 1);
    expect(room?.tokens).toBeCloseTo(5_960, -1);
  });

  describe('counts a file', () => {
    const files = [{ data: 'x'.repeat(4_000_000), mediaType: 'application/pdf' }];
    const withFile: RenderedMessage = {
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'What is it?' },
          ...files.map((file) => ({ type: 'file' as const, ...file })),
        ],
      },
    };
    const asked = entry(UserMessage.make({ text: 'What is it?', files }));

    test('like a picture, not by its bytes, until the provider did', () => {
      expect(roomFor(2_000, '', [withFile])).toBeUndefined();
      expect(roomFor(1_000, '', [withFile])).toMatchObject({ perFile: 1_600 });
      const room = roomFor(10_000, '', [withFile, message('A contract.', 50_010)]);
      expect(room?.perFile).toBeCloseTo(50_000, -2);
    });

    test('however large it is while the turn is about it, but not any longer', () => {
      const answered = [withFile, message('A contract.', 50_010)];
      expect(roomFor(10_000, '', [...answered, message('A result.')], asked)).toBeUndefined();
      expect(
        roomFor(10_000, '', [...answered, message('And?')], entry(user('And?'))),
      ).toBeDefined();
      // Another one now, which may just as well be small.
      expect(roomFor(10_000, '', [...answered, withFile], asked)).toBeDefined();
    });
  });
});

describe('roomFor what a tool has shown the model', () => {
  const result = { type: 'tool-result', toolCallId: 'a', toolName: 'refund' } as const;
  const shown = (text: string, output: unknown = 'ok'): RenderedMessage => ({
    message: {
      role: 'tool',
      content: [{ ...result, output, content: [{ type: 'text', text }, picture] }],
    },
  });

  test('counts a picture like one of the user, not by its bytes', () => {
    expect(roomFor(2_000, '', [shown('Look')])).toBeUndefined();
    expect(roomFor(1_000, '', [shown('Look')])).toMatchObject({ perFile: 1_600 });
  });

  test('counts the texts next to it, and not the output that the model does not get', () => {
    expect(roomFor(2_000, '', [shown('x'.repeat(4_000))])).toBeDefined();
    expect(roomFor(2_000, '', [shown('Look', 'x'.repeat(4_000))])).toBeUndefined();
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

  test('gives what came of a task in the background as much as one output', () => {
    const over = (toolCallId: string, output: unknown) =>
      inRun(toolCallId, TaskFinished.make({ toolCallId, toolName: 'refund', output }));
    const conversation = conversationOf(
      historyOf(over('a', 'x'.repeat(500)), over('b', { found: 2 })),
    );
    expect(outputsOf(withCappedOutputs(conversation, 100))).toEqual([
      `${'x'.repeat(100)}\n[The first 100 of 500 characters. The rest was left out.]`,
      { found: 2 },
    ]);
  });

  test('cuts the texts that a tool has shown the model, never a file', () => {
    const conversation = conversationOf(
      historyOf(inRun('r1', user('Hi'), ...shows('a', 'x'.repeat(500), 'y'.repeat(500)))),
    );
    const capped = withCappedOutputs(conversation, 100);

    expect(contentsOf(capped)).toEqual([
      [
        {
          type: 'text',
          text: `${'x'.repeat(100)}\n[The first 100 of 500 characters. The rest was left out.]`,
        },
        picture,
      ],
    ]);
    // Nobody reads that, so it takes no room.
    expect(outputsOf(capped)).toEqual(['y'.repeat(500)]);
    expect(withCappedOutputs(conversation, 1_000)).toEqual(conversation);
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
  /** The turn that the event `eventId` is about. */
  const turnIn = (state: ConversationState, eventId = 'e1', runId = 'r1'): Turn =>
    turnOf(state, { eventId, runId }) as Turn;
  const room = (tokens: number, more?: Partial<Room>): Room => ({
    tokens,
    scale: 1,
    perFile: 1_600,
    ...more,
  });
  const many = (count: number, size: number, from = 1) =>
    Array.from({ length: count }, (_, n) => step(`s${n + from}`, 'x'.repeat(size))).flat();
  /** Which of the steps still have what the model thought, and which what the provider counted. */
  const stepsWith = (segments: ConversationState['segments'] = []) => {
    const steps = segments.filter(({ data }) => data.kind === 'step');
    const isThought = ({ content }: ModelAssistantMessage) =>
      JSON.stringify(content).includes('Hm.');
    return {
      thoughts: ids(steps.filter(({ data }) => data.kind === 'step' && isThought(data.message))),
      counts: ids(steps.filter(({ data }) => data.kind === 'step' && data.tokens !== undefined)),
    };
  };

  test('first shortens tool outputs, those of the newest segments left out', () => {
    const state = conversationOf(
      historyOf(inRun('r1', user('Hi'), ...step('s0', 'short'), ...many(6, 2_000))),
    );
    const shrunk = shrink(turnIn(state), 10_000, room(3_400));

    expect(shrunk?.older).toEqual([]);
    const lengths = (outputsOf(shrunk ?? state) as string[]).map((text) => text.length);
    expect(lengths.slice(4)).toEqual([2_000, 2_000, 2_000]);
    expect(Math.max(...lengths.slice(0, 4))).toBeLessThan(500);
    // The provider counts anew, and Claude has new thoughts, after the first output that changed:
    // that of `s1`. Only a step that is not over keeps what led to its calls.
    expect(stepsWith(state.segments).thoughts).toHaveLength(7);
    expect(stepsWith(shrunk?.segments)).toEqual({
      thoughts: ['s0', 's1', 's6'],
      counts: ['s0', 's1'],
    });
  });

  test('puts notes in place of the pictures that tools returned, those of the newest left out', () => {
    const events = [1, 2, 3, 4, 5].flatMap((n) => shows(`s${n}`, `Page ${n}`));
    const state = conversationOf(historyOf(inRun('r1', user('Hi'), ...events)));
    const shrunk = shrink(turnIn(state), 10_000, room(7_000));

    expect(shrunk?.older).toEqual([]);
    const whole = (n: number) => [{ type: 'text', text: `Page ${n}` }, picture];
    const noted = (n: number) => [
      { type: 'text', text: `Page ${n}` },
      { type: 'text', text: '(The file "image/png" was left out.)' },
    ];
    expect(contentsOf(shrunk ?? state)).toEqual([noted(1), noted(2), whole(3), whole(4), whole(5)]);
    // The provider counts anew after the first one that is gone.
    expect(stepsWith(shrunk?.segments)).toEqual({ thoughts: ['s1', 's5'], counts: ['s1'] });
  });

  test('then keeps the newest half, and the message of the user', () => {
    const state = conversationOf(
      historyOf(
        inRun('r0', user('Before'), answer('m0', 'Yes.')),
        inRun('r1', user('Hi'), ...many(6, 2_000)),
      ),
    );
    const shrunk = shrink(turnIn(state, 'e3'), 10_000, room(2_600));

    expect(ids(shrunk?.segments)).toEqual(['e3', 's5', 's6']);
    expect(ids(shrunk?.older)).toEqual(['e1', 'm0', 's1', 's2', 's3', 's4']);
    // A summary is written from more than what the model still got to see.
    expect((outputsOf({ segments: shrunk?.older ?? [] }) as string[])[0]).toHaveLength(2_000);
    expect(stepsWith(shrunk?.segments)).toEqual({ thoughts: ['s6'], counts: [] });
  });

  test('goes by what the provider says a text takes', () => {
    const turn = turnIn(conversationOf(historyOf(inRun('r1', user('Hi'), ...many(6, 1_000)))));

    expect(shrink(turn, 10_000, room(4_000))?.older).toEqual([]);
    const dense = shrink(turn, 10_000, room(4_000, { scale: 3 }));
    expect(ids(dense?.segments)).toEqual(['e1', 's5', 's6']);
  });

  test('counts what the model reads of a conversation, not where that was said', () => {
    const { segments } = conversationOf(historyOf(inRun('r1', user('Hi'), ...many(6, 1_000))));
    const elsewhere = { contextId: 'x'.repeat(4_000) };
    const moved = segments.map((one) => ({ ...one, data: { ...one.data, ...elsewhere } }));

    expect(shrink(turnIn({ segments: moved }), 10_000, room(4_000))?.older).toEqual([]);
  });

  describe('the message that the turn is about', () => {
    const long = user('x'.repeat(8_000));

    test('stays, whatever it takes; what is left is for the newest of the turn', () => {
      const state = conversationOf(
        historyOf(inRun('r0', user('Before')), inRun('r1', long, ...many(6, 1_000))),
      );

      expect(ids(shrink(turnIn(state, 'e2'), 1_000, room(2_300))?.segments)).toEqual(['e2', 's6']);
    });

    test('stays after an approval too, although another run began with it', () => {
      const asks = ApprovalRequested.make({
        calls: [{ toolCallId: 's2', toolName: 'refund', input: {} }],
      });
      const [ask, result] = step('s2', 'x'.repeat(1_000)) as [never, never];
      const decided = ApprovalDecided.make({ toolCallId: 's2', approved: true });
      const events = historyOf(
        inRun('r1', user('Hi'), ...many(1, 1_000), ask, asks),
        inRun('r2', decided, result, ...many(4, 1_000, 3)),
      );
      const { eventId } = events.find(({ name }) => name === decided.name)?.meta ?? {};
      const { conversation } = turnIn(conversationOf(events), eventId, 'r2');
      const once = shrink(turnIn(conversation, eventId, 'r2'), 1_000, room(1_000));

      expect(ids(once?.segments)).toEqual(['e1', 's6']);
      // Now the step with the approval is gone. The message is still what it is about.
      const { segments } = conversationOf([...events, ...inRun('r2', ...many(4, 1_000, 7))]);
      const later = segments.filter(({ id }) => id !== 's2');
      const twice = shrink(turnIn({ segments: later }, eventId, 'r2'), 1_000, room(1_000));
      expect(ids(twice?.segments)).toEqual(['e1', 's10']);
    });

    test('stays with what the user wrote since, but not once it is answered', () => {
      const more = [user('And?'), ...many(3, 1_000, 3)];
      const said = AssistantStep.make({
        messageId: 'said',
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Hm.' },
            { type: 'text', text: 'Done.' },
          ],
        },
      });
      const keptOf = (...events: Parameters<typeof inRun>[1][]) => {
        const state = conversationOf(
          historyOf(inRun('r1', user('Hi'), ...many(3, 1_000), ...events)),
        );
        return shrink(turnIn(state), 1_000, room(1_000))?.segments;
      };

      expect(ids(keptOf(...more))).toEqual(['e1', 'e8', 's5']);
      const answered = keptOf(said, ...more);
      expect(ids(answered)).toEqual(['e9', 's5']);
      // What it thought for its answer came after something that is gone now.
      const behind = keptOf(...many(1, 1_000, 4), said, user('And?'));
      expect(stepsWith(behind)).toEqual({ thoughts: [], counts: [] });
    });

    test('is all there is when nothing else is left to take away', () => {
      const alone = conversationOf(historyOf(inRun('r1', long)));
      expect(shrink(turnIn(alone), 1_000, room(500))).toBeUndefined();
    });
  });

  test('leaves its thought to the step with the newest calls, whatever has come after them', () => {
    const over = TaskFinished.make({ toolCallId: 's1', toolName: 'refund', output: 'Found.' });
    const events = [...many(6, 1_000), over, user('Be brief')];
    const state = conversationOf(historyOf(inRun('r1', user('Hi'), ...events)));
    const { segments } = shrink(turnIn(state), 1_000, room(1_000)) ?? {};

    expect(ids(segments)).toEqual(['e1', 's5', 's6', 'e14', 'e15']);
    expect(stepsWith(segments)).toEqual({ thoughts: ['s6'], counts: [] });
  });

  test('leaves its thought to the step before the turn: another run may be in the middle of it', () => {
    const state = conversationOf(
      historyOf(
        inRun('r0', user('x'.repeat(8_000)), ...many(2, 100)),
        inRun('r1', user('Meanwhile'), ...many(1, 100, 3)),
      ),
    );
    const { segments } = shrink(turnIn(state, 'e6'), 10_000, room(2_000)) ?? {};

    expect(ids(segments)).toEqual(['s1', 's2', 'e6', 's3']);
    expect(stepsWith(segments).thoughts).toEqual(['s2', 's3']);
  });

  test('counts a file by itself, however many bytes it has', () => {
    const files = [{ data: 'x'.repeat(400_000), mediaType: 'image/png' }];
    const picture = UserMessage.make({ text: 'Look', files });
    const state = conversationOf(
      historyOf(inRun('r0', picture), inRun('r1', user('And?'), ...many(6, 2_000))),
    );
    const turn = turnIn(state, 'e2');

    expect(shrink(turn, 10_000, room(6_000))?.older).toEqual([]);
    const large = shrink(turn, 10_000, room(6_000, { perFile: 5_000 }));
    expect(ids(large?.older)).toEqual(['e1']);
  });

  test('counts the summary there is, and shortens at least when it cannot summarize', () => {
    const { segments } = conversationOf(historyOf(inRun('r1', user('Hi'), ...many(5, 2_000))));
    const summary = 'x'.repeat(8_000);

    expect(shrink(turnIn({ segments }), 9_000, room(3_000))?.older).toEqual([]);
    expect(shrink(turnIn({ summary, segments }), 9_000, room(3_000))?.older).not.toEqual([]);
  });
});
