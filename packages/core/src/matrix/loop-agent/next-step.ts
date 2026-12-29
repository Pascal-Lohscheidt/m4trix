import type { EventMeta } from '../agent-network/agent-network-event.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import {
  type ConversationEntry,
  type ConversationState,
  type ConversationStep,
  idOf,
  toolCallsOf,
} from '../chat/conversation.js';
import { ANSWER_TOOL_NAME, ChatEventName } from '../chat/event-names.js';
import { turnUpTo, withoutRefused } from '../chat/left-out.js';
import type { ModelToolCall } from '../model/chat-model.js';

type Segments = ConversationState['segments'];

/** The turn a run works on. */
export type Turn = {
  /** What began it: the turn as it is later is read with that. */
  readonly trigger: Trigger;
  /** What its requests are made of: the conversation before it, and what came of it so far. */
  readonly conversation: ConversationState;
  /**
   * The index of the segment that triggered the run: a user message, a step with approvals, or what
   * came of a task.
   */
  readonly start: number;
  /**
   * The indexes of the user messages that it is about: what the user wrote while the agent was at
   * work, too. Without those that it has answered by now, and those that a summary took. In a run
   * that tells what came of a task, that comes first.
   */
  readonly asked: ReadonlyArray<number>;
  /**
   * What was added since the turn began and belongs to other ones: those of other runs, and in this
   * run those of the questions that other agents have asked meanwhile.
   */
  readonly others: Segments;
};

/** What a request has of a turn. */
export type ReadTurn = Pick<Turn, 'trigger' | 'conversation' | 'others'>;

/** The event that a turn is about. */
export type Trigger = Pick<EventMeta, 'eventId' | 'runId'> & {
  /** For one that tells that a task is over: the `toolCallId` of the call that had begun it. */
  readonly task?: string;
  /** For a decision of the user: the `toolCallId` of the call that it is about. */
  readonly decides?: string;
};

export type PendingCall = {
  readonly call: ModelToolCall;
  /** Someone allowed this tool to run, with exactly this input. */
  readonly approved?: Pick<ConversationStep['approvals'][number], 'toolName' | 'input'>;
  /** The answer broke off, so nobody knows whether the input is whole. */
  readonly isCutOff?: boolean;
  /** Its tool had begun when the process was gone: nobody knows how far it came. */
  readonly hasBegun?: boolean;
};

/** What a turn needs next. */
export type NextStep =
  /** `callsLeft` counts this one. */
  | { readonly kind: 'call-model'; readonly callsLeft: number }
  | { readonly kind: 'run-calls'; readonly calls: ReadonlyArray<PendingCall> }
  | { readonly kind: 'ask'; readonly calls: ConversationStep['approvals'] }
  /**
   * This step is the answer after all: the message that it waited for did not come, as the process
   * was gone before it had that.
   */
  | { readonly kind: 'answer'; readonly messageId: string; readonly step: ConversationStep }
  /** The answers of the model never had the wanted type: `problem` is what the last one lacked. */
  | { readonly kind: 'give-up'; readonly problem: string }
  | { readonly kind: 'nothing' };

const MAX_INVALID_ANSWERS = 3;

/**
 * The turn that `trigger` started; `undefined` when there is nothing to do for it, such as after a
 * decision about a call that is not open. What other runs of the same conversation do at the same
 * time is not part of it: no run touches the calls of another one, and what a provider refused of
 * theirs says nothing about this turn.
 */
export function turnOf(state: ConversationState, trigger: Trigger): Turn | undefined {
  const start = startOf(state.segments, trigger);
  if (start < 0) return undefined;
  const own = new Set(turnUpTo(state.segments, start));
  const [first = start] = own;
  const segments: Segments[number][] = [];
  const others: Segments[number][] = [];
  state.segments.forEach((segment, index) => {
    const isOwn = index <= start ? own.has(index) : isOfTurn(segment.data, trigger);
    (index < first || isOwn ? segments : others).push(segment);
  });
  const conversation = withoutRefused({ ...state, segments });
  const at = startOf(conversation.segments, trigger);
  return { trigger, conversation, start: at, asked: askedIn(conversation.segments, at), others };
}

/** Whether what was added since `trigger` belongs to its turn. */
function isOfTurn(data: ConversationEntry, { eventId, runId }: Trigger): boolean {
  // What came of a task is for whoever goes on with the conversation.
  if (data.kind === 'task') return true;
  if (data.runId !== runId) return false;
  // Whoever asks the agent something waits for the answer to that alone.
  if (data.kind === 'user') return !data.asked;
  return data.causationId === undefined || data.causationId === eventId;
}

/** The index of the segment that `trigger` made or decided; -1 without one. */
function startOf(segments: Segments, trigger: Trigger): number {
  const id = idOf(trigger);
  const { eventId, runId, task, decides } = trigger;
  const matching = [
    ({ id: own, data }: Segments[number]) =>
      data.kind === 'step' ? data.decidedBy === id : own === id,
    // The run may have given an answer before that.
    ({ data }: Segments[number]) =>
      data.kind === 'task' && data.toolCallId === task && data.runId === runId,
    // The run has read another decision since, about the same step.
    ({ data }: Segments[number]) =>
      data.kind === 'step' &&
      data.decidedIn === runId &&
      (decides === undefined ||
        data.approvals.some((call) => call.toolCallId === decides && call.decision)),
    // A summary has taken the start of a long turn with it. A decision may be about nothing, too: so
    // what the run has done for something else is no turn of it.
    ({ data }: Segments[number]) =>
      data.runId === runId &&
      (decides === undefined || ('causationId' in data && data.causationId === eventId)),
  ].find((matches) => segments.some(matches));
  return matching ? segments.findIndex(matching) : -1;
}

function askedIn(segments: Segments, start: number): number[] {
  const kinds = segments.map(({ data }) => data.kind);
  const isOfTask = kinds[start] === 'task';
  const first = isOfTask ? start : Math.max(0, kinds.lastIndexOf('user', start));
  let asked: number[] = [];
  segments.slice(first).forEach(({ data }, offset) => {
    if (data.kind === 'user' || (isOfTask && offset === 0)) asked.push(first + offset);
    else if (data.kind === 'step' && isAnswer(data) && kinds[first + offset + 1] === 'user') {
      asked = [];
    }
  });
  return asked;
}

/** What the log of a run says that a process before this one has done in it. */
export type DoneBefore = {
  /** The calls whose tools have begun. */
  readonly begun: ReadonlySet<string>;
  /** The answers that the agent gave, by their `messageId`. */
  readonly answers: ReadonlySet<string>;
  /** The calls that it has asked the user about. */
  readonly asked: ReadonlySet<string>;
  /**
   * Whether it has asked the user about calls for the event that it is given again: because of that,
   * or, when it is a decision, once it had read that as well.
   */
  readonly hasAsked: boolean;
  /** The calls of the tasks that it has told the end of. */
  readonly told: ReadonlySet<string>;
};

/** What `agent` has done in a run with these `events`, when it is given `trigger` again. */
export function doneIn(
  events: ReadonlyArray<Pick<StoredEvent, 'name' | 'meta' | 'payload'>>,
  { agent, trigger }: { readonly agent: string; readonly trigger: Trigger },
): DoneBefore {
  const said = (name: string) =>
    events.filter((event) => event.name === name && event.meta.agentId === agent);
  const callOf = ({ payload }: Pick<StoredEvent, 'payload'>) =>
    (payload as { toolCallId: string }).toolCallId;
  const callsOf = (name: string) => new Set(said(name).map(callOf));
  const questions = said(ChatEventName.approvalRequested);
  const callsIn = ({ payload }: Pick<StoredEvent, 'payload'>) =>
    (payload as { calls: ReadonlyArray<{ toolCallId: string }> }).calls.map((c) => c.toolCallId);
  const { decides } = trigger;
  const at = events.findIndex(({ meta }) => meta.eventId === trigger.eventId);
  return {
    begun: callsOf(ChatEventName.toolStarted),
    told: callsOf(ChatEventName.taskFinished),
    answers: new Set(
      said(ChatEventName.assistantMessage).map(
        ({ payload }) => (payload as { messageId: string }).messageId,
      ),
    ),
    asked: new Set(questions.flatMap(callsIn)),
    hasAsked: questions.some(
      (question) =>
        question.meta.causationId === trigger.eventId ||
        (decides !== undefined &&
          events.indexOf(question) > at &&
          !callsIn(question).includes(decides)),
    ),
  };
}

/**
 * Whether the agent was done with `trigger` before its process was gone: it has asked the user about
 * calls, or given an answer after it. What it said before it had read that is in the conversation
 * before it.
 */
export function isOver(
  { segments }: ConversationState,
  trigger: Trigger,
  { answers, asked, hasAsked }: DoneBefore,
): boolean {
  const start = startOf(segments, trigger);
  const isLast = ({ id, data }: Segments[number]): boolean =>
    answers.has(id) ||
    (data.kind === 'step' && data.approvals.some(({ toolCallId }) => asked.has(toolCallId)));
  return hasAsked || (start >= 0 && segments.slice(start + 1).some(isLast));
}

/**
 * What comes next in a turn. The conversation says it all, so any invocation can go on from where
 * another one stopped, also one whose process is gone. That one may have come so far (`E`: the event
 * that began the turn; what is stored has happened, and nobody knows of anything else):
 *
 * | The last that is stored                       | What comes next                                 |
 * | --------------------------------------------- | ----------------------------------------------- |
 * | `E`, or an answer broke off meanwhile         | the model is asked                              |
 * | a step with calls                             | they run                                        |
 * | …and some have begun (`ToolStarted`)          | those run again, unless their tools forbid it   |
 * | …and some have a result                       | those do not run again                          |
 * | …and all have a result                        | the model is asked                              |
 * | …and all others need an approval              | hooks and tools say so again, and it is asked   |
 * | the approval that was asked for               | nothing (`isOver`), also for others that the    |
 * |                                               | model or whoever asked had read by then         |
 * | a decision, and other calls are still open    | those are asked for, once                       |
 * | a decision, and no call is open               | the approved calls run, as above                |
 * | a message that the user wrote meanwhile       | calls first, then the model reads it            |
 * | a step without calls, as such a message came  | the model is asked. Without the message, that   |
 * |                                               | is the answer (`answer`)                        |
 * | the answer                                    | nothing (`isOver`), also for messages before it |
 * | the end of a task (`ChildRunEnded`)           | it is told what came of it (`TaskFinished`)     |
 * | …and that was told                            | the model is asked                              |
 * | …and the user has a call to decide about, or  | nothing: whoever is given their decision goes   |
 * |    has just done so                           | on, and reads what came of the task             |
 *
 * `begun`: the calls that had begun when the process was gone.
 */
export function nextStep(
  turn: Turn | undefined,
  maxSteps: number,
  begun: DoneBefore['begun'] = new Set(),
): NextStep {
  if (!turn) return { kind: 'nothing' };
  const { segments } = turn.conversation;
  const said = segments.slice(turn.start).filter(({ data }) => data.kind !== 'task');
  const all = said.map(({ data }) => data as Exclude<ConversationEntry, { kind: 'task' }>);
  const newest = all[all.length - 1];
  if (newest?.kind === 'answer') return { kind: 'nothing' };
  if (isForDecision(turn)) return { kind: 'nothing' };

  const step = all.filter((entry): entry is ConversationStep => entry.kind === 'step').pop();
  if (step) {
    const open = step.approvals.filter((call) => call.decision === undefined);
    // What the user wrote after that is there in place of a decision.
    if (open.length > 0 && step === newest) return { kind: 'ask', calls: open };
    const pending = open.length > 0 ? [] : pendingCalls(step, begun);
    if (pending.length > 0) return { kind: 'run-calls', calls: pending };
    if (step === newest && isAnswer(step)) {
      return { kind: 'answer', messageId: said[said.length - 1]?.id as string, step };
    }
  }

  // What came of a task is no reason to go on while the user has a question to answer.
  if (!newest && isAsking(segments)) return { kind: 'nothing' };

  /** What came of what the user wrote last. */
  const own = all.slice(all.map(({ kind }) => kind).lastIndexOf('user') + 1);
  const steps = own.filter((entry): entry is ConversationStep => entry.kind === 'step');
  const invalid = steps.filter(isInvalidAnswer);
  if (invalid.length >= MAX_INVALID_ANSWERS) {
    const result = invalid[invalid.length - 1]?.results[0];
    return { kind: 'give-up', problem: String(result?.output ?? 'It wrote text instead.') };
  }
  // What came of a task may lead to the next one, and so on: the calls of all runs count, until the
  // user writes again. The model always has one more, to tell what came of those that are left.
  const last = segments[segments.length - 1]?.data;
  const calls = !last || last.kind === 'user' ? 0 : last.number;
  return { kind: 'call-model', callsLeft: Math.max(1, maxSteps - calls) };
}

/**
 * Whether the user has decided about calls while the agent told what came of a task. It is given that
 * decision next, and goes on with the calls then: so there is nothing to do for the task.
 */
const isForDecision = ({ trigger, conversation, start }: Turn): boolean =>
  trigger.task !== undefined &&
  conversation.segments
    .slice(0, start)
    .some(({ data }) => data.kind === 'step' && data.decidedIn === trigger.runId);

/** Whether a call waits for the user to say yes or no, and they have not written since. */
function isAsking(segments: Segments): boolean {
  const from = segments.map(({ data }) => data.kind).lastIndexOf('user');
  return segments
    .slice(from + 1)
    .some(
      ({ data }) =>
        data.kind === 'step' &&
        data.cutOff === undefined &&
        data.approvals.some(({ decision }) => decision === undefined),
    );
}

/** The calls of a step that have no result and that nobody refused. */
function pendingCalls(
  { message, results, approvals, stopped }: ConversationStep,
  begun: DoneBefore['begun'],
): PendingCall[] {
  return toolCallsOf(message).flatMap((call) => {
    const { toolCallId } = call;
    if (results.some((result) => result.toolCallId === toolCallId)) return [];
    if (stopped === 'length') return [{ call, isCutOff: true }];
    const pending = { call, ...(begun.has(toolCallId) ? { hasBegun: true } : {}) };
    const approval = approvals.find((asked) => asked.toolCallId === toolCallId);
    if (!approval) return [pending];
    const { toolName, input, decision } = approval;
    return decision?.approved ? [{ ...pending, approved: { toolName, input } }] : [];
  });
}

/** Whether it was the answer, until the user wrote again. Nobody has asked for more then. */
const isAnswer = ({ message, followUp, stopped }: ConversationStep): boolean =>
  toolCallsOf(message).length === 0 && followUp === undefined && stopped !== 'length';

/** Text where a typed answer was wanted, or a typed answer that had to be sent back. */
function isInvalidAnswer({ message }: ConversationStep): boolean {
  const calls = toolCallsOf(message);
  return calls.length === 0 || (calls.length === 1 && calls[0]?.toolName === ANSWER_TOOL_NAME);
}
