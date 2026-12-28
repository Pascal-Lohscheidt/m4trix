import { describe, expect, test } from 'vitest';
import { type ScriptedTurn, scriptedModel } from '../../testing/scripted-model.js';
import { call, conversationOf, historyOf, inRun, says } from '../chat/chat-history.spec-helper.js';
import type { ConversationState } from '../chat/conversation.js';
import { AssistantMessage, AssistantStep, ToolFinished, UserMessage } from '../chat/events.js';
import { fitToBudget } from './compaction.js';
import type { LoopRun } from './loop-run.js';
import { type Trigger, type Turn, turnOf } from './next-step.js';
import type { LoopConfig } from './options.js';

const user = (text: string) => UserMessage.make({ text });
const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });
const step = (id: string) => [
  AssistantStep.make({ messageId: id, message: says('', call(id)) }),
  ToolFinished.make({ toolCallId: id, toolName: 'refund', output: 'x'.repeat(1_900) }),
];
const ids = ({ segments }: ConversationState) => segments.map(({ id }) => id);

/** Fits the turn of `trigger` into 2,000 tokens. By then, `stored` is what is in the store. */
async function shorten(
  state: ConversationState,
  trigger: Trigger,
  summaries: ScriptedTurn[],
  stored = state,
) {
  const summaryModel = scriptedModel(summaries);
  let compacted: ConversationState | undefined;
  const emitted: string[] = [];
  const run = {
    triggerEvent: { name: UserMessage.name, meta: { ...trigger, contextId: 'chat' } },
    signal: new AbortController().signal,
    tracing: { startRun: () => ({ end: async () => {} }) },
    reportUsage: () => {},
    emit: ({ name }: { name: string }) => emitted.push(name),
    conversation: {
      compact: async (next: (state: ConversationState) => Promise<ConversationState>) => {
        compacted = await next(stored);
        return compacted;
      },
    },
  } as unknown as LoopRun;
  const config = { contextTokens: 2_000 } as LoopConfig;
  const turn = turnOf(state, trigger) as Turn;
  const fitting = await fitToBudget(config, run, turn, summaryModel, 'Be kind.');
  return { fitting, compacted, emitted, asked: summaryModel.requests };
}

describe('fitToBudget', () => {
  const long = 'x'.repeat(8_000);
  const { segments } = conversationOf(
    historyOf(inRun('r1', user(long), answer('m1', long)), inRun('r2', user('And now?'))),
  );
  const trigger = { eventId: 'e3', runId: 'r2' };

  test('does not ask for a summary when another run of the chat made room meanwhile', async () => {
    const smaller: ConversationState = { summary: 'They sent x.', segments: segments.slice(-1) };
    const { fitting, asked, emitted } = await shorten({ segments }, trigger, [], smaller);

    // That run has told of it.
    expect(emitted).toEqual([]);
    expect(fitting).toMatchObject({ turn: { conversation: smaller }, isKept: true });
    expect(asked).toHaveLength(0);
  });

  test('goes on when another run of the chat took even the message of the turn', async () => {
    const without: ConversationState = { summary: 'They ask about now.', segments: [] };
    const { fitting, compacted } = await shorten({ segments }, trigger, [], without);

    expect(compacted).toBe(without);
    expect(fitting).toMatchObject({
      isKept: false,
      turn: { conversation: { segments: segments.slice(-1) } },
    });
  });

  test('gives the turn with what came for it while a summary was written', async () => {
    const [more] = conversationOf(historyOf(inRun('r2', user('Quickly')))).segments;
    const since = { segments: [...segments, { ...more, id: 'e4' } as (typeof segments)[number]] };
    const { fitting } = await shorten({ segments }, trigger, ['Half.', 'They sent x.'], since);

    expect(ids(fitting.turn.conversation)).toEqual(['e3', 'e4']);
    expect(fitting).toMatchObject({ turn: { trigger, others: [] }, isKept: true });
  });

  test('takes nothing away from other runs that are at work', async () => {
    const state = conversationOf(
      historyOf(
        inRun('r0', user('Before'), answer('m0', 'Yes.')),
        inRun('r1', user('Read'), ...step('s1'), ...step('s2')),
        inRun('r2', user('Me too'), ...step('other')),
        inRun('r1', ...step('s3'), ...step('s4'), ...step('s5')),
      ),
    );
    const own = { eventId: 'e3', runId: 'r1' };
    const { fitting, compacted, emitted, asked } = await shorten(state, own, [
      'One page.',
      'Four pages.',
    ]);

    expect(compacted?.summary).toBe('Four pages.');
    expect(emitted).toEqual(['chat.conversation-summarized']);
    expect(compacted && ids(compacted)).toEqual(['e3', 'e8', 'other', 's5']);
    for (const id of ['e8', 'other']) {
      expect(compacted?.segments).toContain(state.segments.find((segment) => segment.id === id));
    }
    // It is no business of this run either.
    expect(ids(fitting.turn.conversation)).toEqual(['e3', 's5']);
    expect(JSON.stringify(asked)).toContain('Before');
    expect(JSON.stringify(asked)).not.toContain('Me too');
  });
});
