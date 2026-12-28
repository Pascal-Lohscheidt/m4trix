import { setTimeout as wait } from 'node:timers/promises';
import type { ChatModel, ModelMessage, ModelToolCall } from '@m4trix/core';

type Answer = {
  reasoning: string;
  text?: string;
  calls?: Array<Pick<ModelToolCall, 'toolName' | 'input'>>;
};

/**
 * Stands in for a language model, so that the example runs without a key: it follows a few rules
 * and writes slowly. A `ChatModel` is any object with an `id` and such a `stream`.
 */
export const demoModel: ChatModel = {
  id: 'demo',
  async *stream({ messages }) {
    const { reasoning, text = '', calls = [] } = answerTo(messages);
    for (const word of wordsOf(reasoning)) {
      yield { type: 'reasoning-delta', text: word };
      await wait(20);
    }
    for (const word of wordsOf(text)) {
      yield { type: 'text-delta', text: word };
      await wait(40);
    }
    for (const call of calls) {
      yield { type: 'tool-call', toolCallId: crypto.randomUUID(), ...call };
    }
    yield { type: 'finish', finishReason: calls.length > 0 ? 'tool-calls' : 'stop' };
  },
};

const wordsOf = (text: string): string[] => text.match(/\S+\s*/g) ?? [];

function answerTo(messages: ReadonlyArray<ModelMessage>): Answer {
  const last = messages[messages.length - 1];
  if (last?.role === 'tool') {
    const results = last.content.map(({ toolName, output, isError }) => {
      if (isError) return `${toolName} did not work: ${String(output)}`;
      const { id, book, price, status } = output as Record<string, unknown>;
      return `Order ${id}, "${book}" for ${price} euros, is ${status}.`;
    });
    return { reasoning: 'I have what I need. Now I can answer.', text: results.join('\n') };
  }

  const text = last ? newestTextOf(last) : '';
  const ids = text.match(/\d{4}/g) ?? [];
  if (/story/i.test(text)) {
    return {
      reasoning: 'A story. A long one, so that there is time to stop it.',
      text: 'Once upon a time there was a book that nobody had ever read to the end. '.repeat(20),
    };
  }
  if (ids.length > 0) {
    const toolName = /refund|money/i.test(text) ? 'refund_order' : 'find_order';
    return {
      reasoning: `The customer means ${ids.join(' and ')}. I need ${toolName} for that.`,
      text: 'One moment, please.',
      calls: ids.map((id) => ({ toolName, input: { id } })),
    };
  }
  return {
    reasoning: 'There is no order number in this message.',
    text:
      'I am a script, not a language model. Try "Where are 1001 and 1002?", "Refund 1002" or ' +
      '"Tell me a story".',
  };
}

/** After a turn that was stopped, several messages of the user come as one with several parts. */
function newestTextOf({ content }: ModelMessage): string {
  if (typeof content === 'string') return content;
  const newest = content[content.length - 1];
  return newest?.type === 'text' ? newest.text : '';
}
