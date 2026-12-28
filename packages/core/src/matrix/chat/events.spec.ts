import { describe, expect, expectTypeOf, test } from 'vitest';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ConversationSummarized,
  MessageDiscarded,
  ModelRetried,
  ReasoningDelta,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from './events.js';

const message: ModelAssistantMessage = {
  role: 'assistant',
  model: 'claude',
  content: [
    { type: 'reasoning', text: '', providerData: { anthropic: { signature: 'c2ln' } } },
    { type: 'text', text: 'Let me look.' },
    { type: 'tool-call', toolCallId: 'a', toolName: 'search', input: { q: [1, null] } },
    { type: 'tool-call', toolCallId: 'b', toolName: 'search', invalidInput: '{"q":' },
  ],
};

describe('chat events', () => {
  test('have the names and the transience clients and stores rely on', () => {
    const events = [
      UserMessage,
      TextDelta,
      ReasoningDelta,
      MessageDiscarded,
      AssistantStep,
      ToolStarted,
      ToolFinished,
      AssistantMessage,
      ApprovalRequested,
      ApprovalDecided,
      ConversationSummarized,
      ModelRetried,
    ];

    expect(events.map(({ name, transient }) => [name, transient])).toEqual([
      ['chat.user-message', false],
      ['chat.text-delta', true],
      ['chat.reasoning-delta', true],
      ['chat.message-discarded', true],
      ['chat.assistant-step', false],
      ['chat.tool-started', false],
      ['chat.tool-finished', false],
      ['chat.assistant-message', false],
      ['chat.approval-requested', false],
      ['chat.approval-decided', false],
      ['chat.conversation-summarized', true],
      ['chat.model-retried', true],
    ]);
  });

  test('carry an answer of a model unchanged, what only its provider understands included', () => {
    const step = AssistantStep.make({ messageId: 'm1', message });
    const stored = JSON.parse(JSON.stringify(step.payload));

    expect(AssistantStep.fromJson(stored).payload).toEqual({ messageId: 'm1', message });
    expectTypeOf(step.payload.message).toExtend<ModelAssistantMessage>();
    expectTypeOf<ModelAssistantMessage>().toExtend<(typeof step)['payload']['message']>();
  });

  test('take files next to the text of a user', () => {
    const file = { data: 'iVBORw0=', mediaType: 'image/png', filename: 'a.png' };

    expect(UserMessage.make({ text: 'What is this?', files: [file] }).payload.files).toEqual([
      file,
    ]);
    // @ts-expect-error a user says something, with or without files
    expect(() => UserMessage.make({ files: [file] })).toThrow('- text: ');
  });
});
