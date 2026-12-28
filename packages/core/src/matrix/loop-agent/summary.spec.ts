import { describe, expect, test } from 'vitest';
import { call, conversationOf, historyOf, inRun, says } from '../chat/chat-history.spec-helper.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import type { ModelRequest } from '../model/chat-model.js';
import { summaryOf } from './summary.js';

const user = (text: string) => UserMessage.make({ text });
const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });

/** Asks for a summary and keeps what was asked. */
const summarize = async (
  conversation: { readonly summary?: string; readonly segments: Parameters<typeof summaryOf>[1] },
  budget = 100_000,
  answers: ReadonlyArray<string> = [],
) => {
  const requests: ModelRequest[] = [];
  const summary = await summaryOf(
    conversation.summary,
    conversation.segments,
    budget,
    async (request) => {
      requests.push(request);
      return answers[requests.length - 1] ?? `Summary ${requests.length}.`;
    },
  );
  return { summary, requests, transcripts: requests.map(({ messages }) => messages[0]?.content) };
};

describe('summaryOf', () => {
  test('asks for the summary of all that happened, one request for a short conversation', async () => {
    const { segments } = conversationOf(
      historyOf(
        inRun(
          'r1',
          UserMessage.make({
            text: 'Refund it',
            files: [
              { data: 'iVBOR', mediaType: 'image/png', filename: 'bill.png' },
              { data: 'x', mediaType: 'a/b' },
            ],
          }),
          AssistantStep.make({
            messageId: 'm1',
            message: says('One moment.', call('a', { id: 7 }), call('b')),
          }),
          ToolFinished.make({ toolCallId: 'a', toolName: 'refund', output: { ok: true } }),
          AssistantStep.make({
            messageId: 'm2',
            message: { role: 'assistant', content: 'Almost there.' },
          }),
          // An agent of your own may leave the input out.
          AssistantStep.make({
            messageId: 'm2b',
            message: says('', { type: 'tool-call', toolCallId: 'd', toolName: 'ping' }),
          }),
          answer('m3', 'Done.'),
        ),
        inRun(
          'r2',
          user('And this one'),
          AssistantStep.make({ messageId: 'm4', message: says('', call('c')) }),
          ApprovalRequested.make({ calls: [{ toolCallId: 'c', toolName: 'refund', input: {} }] }),
        ),
        inRun(
          'r3',
          ApprovalDecided.make({ toolCallId: 'c', approved: false }),
          AssistantMessage.make({
            messageId: 'm5',
            text: '',
            message: says('', call('typed')),
            output: { total: 3 },
          }),
        ),
      ),
    );
    const { summary, requests, transcripts } = await summarize({
      summary: 'They are Ann.',
      segments,
    });

    expect(summary).toBe('Summary 1.');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.system).toMatch(/earlier summary: carry everything in it over/);
    expect(transcripts[0]).toBe(
      [
        '[Earlier summary]\nThey are Ann.',
        '[User]\nRefund it\n(File: bill.png)\n(File: a/b)',
        '[Assistant]\nOne moment.',
        '[Tool refund({"id":7})]\n{"ok":true}',
        '[Tool refund({})]\n(no result)',
        '[Assistant]\nAlmost there.',
        '[Tool ping()]\n(no result)',
        '[Assistant]\nDone.',
        '[User]\nAnd this one',
        '[Tool refund({})]\n(refused by the user)',
        '[Assistant]\n{"total":3}',
      ].join('\n\n'),
    );
  });

  test('asks in pieces for a long one, each with the summary of those before', async () => {
    const { segments } = conversationOf(
      historyOf(inRun('r1', ...['a', 'b', 'c', 'd'].map((letter) => user(letter.repeat(700))))),
    );
    const { summary, transcripts } = await summarize({ segments }, 800);

    expect(summary).toBe('Summary 2.');
    expect(transcripts).toHaveLength(2);
    expect(transcripts[0]).toMatch(/^\[User\]\na+\n\n\[User\]\nb+$/);
    expect(transcripts[1]).toMatch(/^\[Earlier summary\]\nSummary 1\.\n\n\[User\]\nc+/);
  });

  test('cuts long texts and outputs, so that every request fits', async () => {
    const { segments } = conversationOf(
      historyOf(
        inRun(
          'r1',
          user('x'.repeat(9_000)),
          AssistantStep.make({
            messageId: 'm1',
            message: says('', call('a', { long: 'y'.repeat(9_000) }), {
              type: 'tool-call',
              toolCallId: 'b',
              toolName: 'refund',
              invalidInput: '{',
            }),
          }),
          ToolFinished.make({ toolCallId: 'a', toolName: 'refund', output: 'z'.repeat(9_000) }),
        ),
      ),
    );
    const { transcripts } = await summarize({ segments }, 4_000);

    const [text] = transcripts as string[];
    expect(text?.match(/x+/)?.[0]).toHaveLength(4_000);
    expect(text?.match(/y+/)?.[0].length).toBeLessThan(1_500);
    expect(text?.match(/z+/)?.[0]).toHaveLength(1_500);
    expect(text).toContain('… (7500 more characters)');
    expect(text).toContain('[Tool refund({)]');
  });

  test('fails when a model answers with nothing: there would be no trace of what is gone', async () => {
    const { segments } = conversationOf(historyOf(inRun('r1', user('Hi'))));

    await expect(summarize({ segments }, 1_000, [' '])).rejects.toThrow('empty summary');
  });
});
