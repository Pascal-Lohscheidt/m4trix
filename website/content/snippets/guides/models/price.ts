import { claude } from './claude';

// #region price
import type { ChatModel } from '@m4trix/core';

/** Dollars for a million tokens, from the price list of your provider. */
type Price = { input: number; cachedInput: number; output: number };

export const withPrice = (model: ChatModel, price: Price): ChatModel => ({
  id: model.id,
  async *stream(request, options) {
    for await (const part of model.stream(request, options)) {
      if (part.type !== 'finish' || !part.usage) {
        yield part;
        continue;
      }
      const { inputTokens = 0, cacheReadTokens = 0, outputTokens = 0 } = part.usage;
      const dollars =
        (inputTokens - cacheReadTokens) * price.input +
        cacheReadTokens * price.cachedInput +
        outputTokens * price.output;
      yield { ...part, usage: { ...part.usage, costUsd: dollars / 1_000_000 } };
    }
  },
});

export const model = withPrice(claude, { input: 5, cachedInput: 0.5, output: 25 });
// #endregion price
