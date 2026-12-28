import { expect, test } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { conversationOf, historyOf, inRun, says } from '../chat/chat-history.spec-helper.js';
import type { ConversationState } from '../chat/conversation.js';
import { AssistantMessage, UserMessage } from '../chat/events.js';
import { fitToBudget } from './compaction.js';
import type { LoopRun } from './loop-run.js';
import { type Turn, turnOf } from './next-step.js';
import type { LoopConfig } from './options.js';

test('does not ask for a summary when another run of the chat made room meanwhile', async () => {
  const user = (text: string) => UserMessage.make({ text });
  const long = 'x'.repeat(8_000);
  const answer = AssistantMessage.make({ messageId: 'm1', text: long, message: says(long) });
  const old = inRun('r1', user(long), answer);
  const now = inRun('r2', user('And now?'));
  const { segments } = conversationOf(historyOf(old, now));
  const smaller: ConversationState = { summary: 'They sent x.', segments: segments.slice(-1) };
  const trigger = { eventId: 'e3', runId: 'r2' };

  const run = {
    triggerEvent: { meta: { ...trigger, contextId: 'chat' } },
    signal: new AbortController().signal,
    folds: {
      modelConversation: {
        compact: async (next: (state: ConversationState) => Promise<ConversationState>) =>
          next(smaller),
      },
    },
  } as unknown as LoopRun;
  const summaryModel = scriptedModel([]);
  const config = { contextTokens: 2_000 } as LoopConfig;
  const turn = turnOf({ segments }, trigger) as Turn;

  const fitting = await fitToBudget(config, run, { segments }, turn, summaryModel, 'Be kind.');
  expect(fitting).toEqual({ conversation: smaller, isKept: true });
  expect(summaryModel.requests).toHaveLength(0);
});
