/**
 * Whatever happened in a conversation, the next request is one every provider accepts: random
 * events in any order, cut after every one of them, as a crash or a cancel would. Deterministic:
 * fixed seeds of a fixed generator.
 */
import { describe, expect, test } from 'vitest';
import { conversationOf, historyOf, inRun } from './chat-history.spec-helper.js';
import { UserMessage } from './events.js';
import { modelMessages } from './model-messages.js';
import { brokenRules } from './provider-rules.spec-helper.js';
import { randomHistory } from './random-history.spec-helper.js';

describe('modelMessages of any history', () => {
  test('is a request every provider accepts, wherever the history was cut', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const events = randomHistory(seed, 25);
      for (let cut = 0; cut <= events.length; cut++) {
        const history = historyOf(
          events.slice(0, cut),
          inRun('next', UserMessage.make({ text: 'And now?' })),
        );
        const messages = modelMessages(conversationOf(history));

        const broken = brokenRules(messages);
        if (broken.length > 0) {
          expect({ seed, cut, broken, history }).toMatchObject({ broken: [] });
        }
      }
    }
  });
});
