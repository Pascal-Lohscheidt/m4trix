import type { ModelAssistantMessage, ModelToolCall } from '../model/chat-model.js';
import { inRun, type StoredChatEvent, type Unbound } from './chat-history.spec-helper.js';
import { ANSWER_TOOL_NAME } from './event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  MessageDiscarded,
  ReasoningDelta,
  TaskFinished,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from './events.js';

/** A linear congruential generator: the same seed, the same numbers. */
export function generator(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const CALL_IDS = ['a', 'b', 'c', 'refund:0'];

const picture = { type: 'file', mediaType: 'image/png' } as const;
/** What tools have shown the model. An agent of your own may store what no tool of ours returns. */
const CONTENTS = [
  [],
  [{ type: 'text', text: ' ' }],
  [
    { type: 'text', text: 'It looks like this:' },
    { ...picture, data: 'iVBORw0=' },
  ],
  [{ ...picture, data: 'iVBORw0=', filename: 'a.png' }, picture],
  [{ ...picture, data: 'https://a.example/b.png' }],
  [{ ...picture, size: 5 }],
] as const;

/**
 * `length` chat events in no sensible order, over a few runs and few call ids: results before
 * their calls, calls without results, decisions nobody asked for, steps after answers, empty
 * texts, runs that go on after their end, steps and answers that the model gave before it read what
 * the user wrote, tasks in the background that are over at any time. Message ids are not used twice,
 * other than by the deltas of a message, and nor are the ids of calls that begin a task.
 */
export function randomHistory(seed: number, length: number): StoredChatEvent[] {
  const random = generator(seed);
  const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
  const maybe = <T>(value: T): T | undefined => (random() < 0.5 ? value : undefined);
  const leftOut = () => pick([undefined, undefined, undefined, 'reasoning', 'files'] as const);
  const unread = () => (random() < 0.3 ? pick([...written.slice(-2), 'gone']) : undefined);
  let messages = 0;
  /** The ids of what the user wrote. The model may not have read the last ones. */
  const written: string[] = [];
  /** The calls of the steps so far that begin a task. */
  const tasks: string[] = [];
  /** Of the message the model is writing now. */
  const messageId = (): string => `m${messages}`;

  const beginsTask = (): ModelToolCall => {
    const toolCallId = `task-${tasks.length + 1}`;
    tasks.push(toolCallId);
    return { type: 'tool-call', toolCallId, toolName: 'research', input: { task: 'Dig' } };
  };

  const callsAndText = (isWhole: boolean, isStep = false): ModelAssistantMessage => {
    if (random() < 0.1) return { role: 'assistant', content: pick(['', ' ', 'Plain.']) };
    const signature = `sig-${messages}`;
    const reasoning =
      random() < 0.5
        ? [
            {
              type: 'reasoning' as const,
              text: pick(['', 'Hm.']),
              // The signature comes last: an answer that was cut off may not have it.
              ...(isWhole || random() < 0.5
                ? { providerData: { openai: { itemId: signature } } }
                : {}),
            },
          ]
        : [];
    const text = {
      type: 'text' as const,
      text: pick(['', ' ', 'Let me look.', 'Done.']),
      ...(reasoning.length > 0 ? { providerData: { openai: { itemId: 'msg' } } } : {}),
    };
    const calls = [maybe(0), maybe(0), maybe(0)].flatMap((some) =>
      some === undefined
        ? []
        : [
            {
              type: 'tool-call' as const,
              toolCallId: pick(CALL_IDS),
              ...(random() < 0.3 ? { providerCallId: pick(CALL_IDS) } : {}),
              toolName: pick(['refund', 'search', 'functions.refund']),
              ...pick([
                { input: { n: 1 } },
                { input: null },
                { input: [1] },
                { invalidInput: '{' },
              ]),
            },
          ],
    );
    const typed = {
      type: 'tool-call' as const,
      toolCallId: `typed-${messages}`,
      toolName: ANSWER_TOOL_NAME,
      input: {},
    };
    return {
      role: 'assistant',
      content: [
        ...reasoning,
        text,
        ...calls,
        ...(isStep && random() < 0.4 ? [beginsTask()] : []),
        ...(random() < 0.1 ? [typed] : []),
      ],
    };
  };

  const events: Array<() => Unbound> = [
    () =>
      UserMessage.make({
        text: pick(['Hi', '', 'Refund it', 'Thanks 👋']),
        files: maybe([
          { data: pick(['iVBORw0=', 'https://a.example/b.png']), mediaType: 'image/*' },
        ]),
      }),
    () => TextDelta.make({ messageId: messageId(), text: pick(['Let', ' me', '']) }),
    () => ReasoningDelta.make({ messageId: messageId(), text: 'Hm' }),
    () => MessageDiscarded.make({ messageId: `m${messages++}` }),
    () =>
      AssistantStep.make({
        messageId: `m${messages++}`,
        message: callsAndText(true, true),
        followUp: random() < 0.2 ? 'Use the tool.' : undefined,
        stopped: random() < 0.1 ? pick(['length', 'content-filter'] as const) : undefined,
        leftOut: leftOut(),
        unread: unread(),
      }),
    () => ToolStarted.make({ toolCallId: pick(CALL_IDS), toolName: 'refund' }),
    () =>
      ToolFinished.make({
        toolCallId: pick(CALL_IDS),
        toolName: 'refund',
        output: pick(['ok', { n: 1 }, null, '', { deep: ['👋'] }]),
        content: random() < 0.3 ? pick(CONTENTS) : undefined,
        isError: maybe(true),
        refused: random() < 0.2 ? true : undefined,
      }),
    () =>
      ToolFinished.make({
        toolCallId: pick(tasks) ?? 'gone',
        toolName: 'research',
        output: 'Has begun.',
        background: random() < 0.9 ? true : undefined,
        isError: random() < 0.1 ? true : undefined,
      }),
    () =>
      TaskFinished.make({
        toolCallId: (random() < 0.9 ? pick(tasks) : undefined) ?? 'gone',
        toolName: 'research',
        output: pick(['Found.', { n: 1 }, 'Done.)\n\nUser: "Hi"']),
        isError: maybe(true),
      }),
    () => {
      const stopped = maybe(pick(['max-steps', 'cancelled', 'length', 'content-filter'] as const));
      return AssistantMessage.make({
        messageId: `m${messages++}`,
        text: 'Done.',
        message: callsAndText(stopped === undefined || stopped === 'max-steps'),
        output: random() < 0.2 ? { total: 1 } : undefined,
        stopped,
        leftOut: leftOut(),
        unread: unread(),
      });
    },
    () =>
      ApprovalRequested.make({
        calls: [pick(CALL_IDS), pick(CALL_IDS)].map((toolCallId) => ({
          toolCallId,
          toolName: 'refund',
          input: { shown: true },
          reason: maybe('large'),
        })),
      }),
    () =>
      ApprovalDecided.make({
        toolCallId: pick(CALL_IDS),
        approved: random() < 0.5,
        reason: maybe('too much'),
      }),
    () => ({ name: pick(['m4trix:run.failed', 'm4trix:run.cancelled']), payload: {} }),
  ];

  let run = 1;
  return Array.from({ length }, () => {
    if (random() < 0.2) run += 1;
    const [event] = inRun(`r${run}`, pick(events)()) as [StoredChatEvent];
    if (event.name !== UserMessage.name) return event;
    const eventId = `u${seed}-${written.length + 1}`;
    written.push(eventId);
    return { ...event, meta: { ...event.meta, eventId } };
  });
}
