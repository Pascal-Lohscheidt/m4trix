import type { EventMeta } from '../agent-network/agent-network-event.js';
import {
  type ConversationState,
  type ConversationStep,
  idOf,
  toolCallsOf,
} from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import type { ModelToolCall } from '../model/chat-model.js';

/** The turn a run works on. */
export type Turn = {
  /** What it is about: the conversation up to its trigger, and what the run added since. */
  readonly conversation: ConversationState;
  /** The index of the segment that triggered it: a user message, or a step with approvals. */
  readonly start: number;
};

export type Trigger = Pick<EventMeta, 'eventId' | 'runId'>;

export type PendingCall = {
  readonly call: ModelToolCall;
  /** Someone allowed this tool to run, with exactly this input. */
  readonly approved?: Pick<ConversationStep['approvals'][number], 'toolName' | 'input'>;
};

/** What a turn needs next. */
export type NextStep =
  /** `callsLeft` counts this one. */
  | { readonly kind: 'call-model'; readonly callsLeft: number }
  | { readonly kind: 'run-calls'; readonly calls: ReadonlyArray<PendingCall> }
  | { readonly kind: 'ask'; readonly calls: ConversationStep['approvals'] }
  /** The answers of the model never had the wanted type: `problem` is what the last one lacked. */
  | { readonly kind: 'give-up'; readonly problem: string }
  | { readonly kind: 'nothing' };

const MAX_INVALID_ANSWERS = 3;

/**
 * The turn of the run that `trigger` started; `undefined` when there is nothing to do for it, such
 * as after a decision about a call that is not open. What other runs of the same conversation do
 * at the same time is not part of it: no run touches the calls of another one.
 */
export function turnOf(state: ConversationState, trigger: Trigger): Turn | undefined {
  const start = startOf(state.segments, trigger);
  if (start < 0) return undefined;
  const added = state.segments.slice(start + 1).filter(({ data }) => data.runId === trigger.runId);
  const segments = [...state.segments.slice(0, start + 1), ...added];
  return { conversation: { ...state, segments }, start };
}

/** The index of the segment that `trigger` made or decided; -1 without one. */
export function startOf(segments: ConversationState['segments'], trigger: Trigger): number {
  const id = idOf(trigger);
  const start = segments.findIndex((segment) =>
    segment.data.kind === 'step' ? segment.data.decidedBy === id : segment.id === id,
  );
  // A summary may have taken the start of a long turn with it.
  return start < 0 ? segments.findIndex(({ data }) => data.runId === trigger.runId) : start;
}

/**
 * What comes next in a turn. The conversation says it all, so any invocation can go on from where
 * another one stopped.
 */
export function nextStep(turn: Turn | undefined, maxSteps: number): NextStep {
  if (!turn) return { kind: 'nothing' };
  const own = turn.conversation.segments.slice(turn.start).map(({ data }) => data);
  const newest = own[own.length - 1];
  if (newest?.kind === 'answer') return { kind: 'nothing' };

  if (newest?.kind === 'step') {
    const calls = newest.approvals.filter((call) => call.decision === undefined);
    if (calls.length > 0) return { kind: 'ask', calls };
    const pending = pendingCalls(newest);
    if (pending.length > 0) return { kind: 'run-calls', calls: pending };
  }

  const steps = own.filter((entry): entry is ConversationStep => entry.kind === 'step');
  const invalid = steps.filter(isInvalidAnswer);
  if (invalid.length >= MAX_INVALID_ANSWERS) {
    const result = invalid[invalid.length - 1]?.results[0];
    return { kind: 'give-up', problem: String(result?.output ?? 'It wrote text instead.') };
  }
  const { number = 0 } = steps[steps.length - 1] ?? {};
  return { kind: 'call-model', callsLeft: Math.max(1, maxSteps - number) };
}

/** The calls of a step that have no result and that nobody refused. */
function pendingCalls({ message, results, approvals }: ConversationStep): PendingCall[] {
  return toolCallsOf(message).flatMap((call) => {
    if (results.some(({ toolCallId }) => toolCallId === call.toolCallId)) return [];
    const approval = approvals.find(({ toolCallId }) => toolCallId === call.toolCallId);
    if (!approval) return [{ call }];
    const { toolName, input, decision } = approval;
    return decision?.approved ? [{ call, approved: { toolName, input } }] : [];
  });
}

/** Text where a typed answer was wanted, or a typed answer that had to be sent back. */
function isInvalidAnswer({ message }: ConversationStep): boolean {
  const calls = toolCallsOf(message);
  return calls.length === 0 || (calls.length === 1 && calls[0]?.toolName === ANSWER_TOOL_NAME);
}
