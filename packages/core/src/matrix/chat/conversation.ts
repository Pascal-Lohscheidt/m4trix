import { Schema as S } from 'effect';
import {
  type AgentNetworkEventDef,
  defineEvent,
  type EventMeta,
  isQuestion,
} from '../agent-network/agent-network-event.js';
import { type Segment, SegmentedFold, type SegmentedState } from '../context/segmented-fold.js';
import type { ModelAssistantMessage, ModelToolCall } from '../model/chat-model.js';
import { isSilent } from './apply-chat-event.js';
import { chatMessages } from './chat-messages.js';
import { RunEndName } from './event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantContent,
  AssistantMessage,
  AssistantStep,
  ChatFile,
  LeftOut,
  RequestedApproval,
  Stopped,
  TaskFinished,
  ToolContent,
  ToolFinished,
  UserMessage,
} from './events.js';

const Decision = S.Struct({ approved: S.Boolean, reason: S.optional(S.String) });

/** The run that worked on the turn ended after this entry, without an answer. */
const cutOff = S.optional(
  S.Struct({ status: S.Literals(['failed', 'cancelled']), runId: S.String }),
);

const UserEntry = S.Struct({
  kind: S.Literal('user'),
  runId: S.String,
  contextId: S.String,
  text: S.String,
  files: S.optional(S.Array(ChatFile)),
  /** The run that it was sent as, where one at work has taken it. */
  sentAs: S.optional(S.String),
  /** Another agent has asked it (`ask`), and waits for the answer to this one alone. */
  asked: S.optional(S.Literal(true)),
  /** The app has written it for the model, in place of a turn that this has declined to answer. */
  isNote: S.optional(S.Literal(true)),
  cutOff,
});

/** The event that it was said for: the message, the decision or the end of a task. */
const causationId = S.optional(S.String);

/**
 * Which call of the model it comes from, counted from 1 since the user wrote last, over all runs. A
 * summary may have replaced those before it.
 */
const number = S.Number;

const StepEntry = S.Struct({
  kind: S.Literal('step'),
  runId: S.String,
  contextId: S.String,
  causationId,
  number,
  message: AssistantContent,
  followUp: S.optional(S.String),
  stopped: S.optional(S.Literals(['length', 'content-filter'])),
  leftOut: S.optional(LeftOut),
  tokens: S.optional(S.Number),
  /** In the order they came. */
  results: S.Array(
    S.Struct({
      toolCallId: S.String,
      toolName: S.String,
      output: S.Unknown,
      content: S.optional(ToolContent),
      isError: S.optional(S.Boolean),
      errorName: S.optional(S.String),
      refused: S.optional(S.Boolean),
      outcomeUnknown: S.optional(S.Boolean),
      background: S.optional(S.Literal(true)),
    }),
  ),
  /** The calls that need a yes, and what was decided about each. */
  approvals: S.Array(S.Struct({ ...RequestedApproval.fields, decision: S.optional(Decision) })),
  /** The event of the newest decision: of several at once, its run is the one that goes on. */
  decidedBy: S.optional(S.String),
  /** The run of that decision. */
  decidedIn: S.optional(S.String),
  cutOff,
});

const AnswerEntry = S.Struct({
  kind: S.Literal('answer'),
  runId: S.String,
  contextId: S.String,
  causationId,
  number,
  message: AssistantContent,
  text: S.String,
  output: S.optional(S.Unknown),
  stopped: S.optional(Stopped),
  leftOut: S.optional(LeftOut),
  tokens: S.optional(S.Number),
});

/** What came of a task that a call had begun in the background: a note of the app for the model. */
const TaskEntry = S.Struct({
  kind: S.Literal('task'),
  runId: S.String,
  contextId: S.String,
  /** That of the last call of the model before it. */
  number,
  toolCallId: S.String,
  toolName: S.String,
  output: S.Unknown,
  isError: S.optional(S.Boolean),
  errorName: S.optional(S.String),
});

const Entry = S.Union([UserEntry, StepEntry, AnswerEntry, TaskEntry]);

/**
 * One unit of a conversation: a user message, a step with all its results, an answer, or what came
 * of a task in the background.
 */
export type ConversationEntry = typeof Entry.Type;
export type ConversationStep = typeof StepEntry.Type;
/** What folding a `Conversation` gives: its entries, after the summary of what came before them. */
export type ConversationState = SegmentedState<ConversationEntry, string>;
type Segments = ReadonlyArray<Segment<ConversationEntry>>;

/** What the model reads of a call that was cut off, once and for all: what it has thought hangs on it. */
export const INTERRUPTED =
  'This call was interrupted before its result arrived. It may have taken effect: check before you ' +
  'call the tool again.';

/** A call as it is stored: under an id of its own, next to the one of the provider. */
export type StoredToolCall = ModelToolCall & { readonly providerCallId?: string };

export const toolCallsOf = (message: ModelAssistantMessage): ReadonlyArray<StoredToolCall> =>
  typeof message.content === 'string'
    ? []
    : message.content.filter((part): part is StoredToolCall => part.type === 'tool-call');

/** Whether the model said it: a step or an answer. */
export const isSaid = (data: ConversationEntry): data is SaidEntry =>
  data.kind === 'step' || data.kind === 'answer';
export type SaidEntry = Extract<ConversationEntry, { kind: 'step' | 'answer' }>;

/** The run that works on the turn of the entry: the one of the decision goes on with it. */
const runOf = (data: ConversationEntry): string =>
  (data.kind === 'step' ? data.decidedIn : undefined) ?? data.runId;

/** Whether a page shows that the agent said or did something there. */
const isShown = (data: ConversationEntry): boolean =>
  data.kind === 'answer' ||
  (data.kind === 'step' && (data.cutOff !== undefined || !isSilent(data.message)));

/** The index of the last entry that `matches`; -1 without one. */
export function lastIndex(
  segments: Segments,
  matches: (data: ConversationEntry) => boolean,
): number {
  let index = segments.length - 1;
  while (index >= 0 && !matches((segments[index] as Segment<ConversationEntry>).data)) index -= 1;
  return index;
}

/**
 * How often the model was called since the user wrote last, for what the run `runId` says next. One
 * that a decision or the end of a task has begun goes on with what other runs have said.
 */
export function callsSoFar(segments: Segments, runId: string): number {
  const own = lastIndex(segments, (data) => runOf(data) === runId);
  const newest = segments[own < 0 ? segments.length - 1 : own]?.data;
  return !newest || newest.kind === 'user' ? 0 : newest.number;
}

/** The newest step that made the call. */
function findCall(
  segments: Segments,
  toolCallId: string,
): { readonly step: ConversationStep; readonly index: number } | undefined {
  const madeIt = (call: ModelToolCall): boolean => call.toolCallId === toolCallId;
  const index = lastIndex(
    segments,
    (data) => data.kind === 'step' && toolCallsOf(data.message).some(madeIt),
  );
  const step = segments[index]?.data;
  return step?.kind === 'step' ? { step, index } : undefined;
}

/** `state` with `change` applied to the newest step that made the call; as it was without one. */
function changeStepOf(
  state: ConversationState,
  toolCallId: string,
  change: (step: ConversationStep, index: number) => ConversationStep,
): ConversationState {
  const found = findCall(state.segments, toolCallId);
  if (!found) return state;
  const segments = [...state.segments];
  const segment = segments[found.index] as Segment<ConversationEntry>;
  segments[found.index] = { ...segment, data: change(found.step, found.index) };
  return { ...state, segments };
}

/** What an event is known by here. The runtime gives each one an id; a history made by hand may not. */
export const idOf = ({ eventId, runId }: Pick<EventMeta, 'eventId' | 'runId'>): string =>
  eventId ?? runId;

/**
 * `state` with a note at the last entry of the run that it did not get further, if it was at work.
 * What the page says about it decides, so that a chat looks the same when it is loaded.
 */
function cutOffBy(
  state: ConversationState,
  runId: string,
  status: 'failed' | 'cancelled',
): ConversationState {
  const { segments } = state;
  let start = segments.length - 1;
  while (start > 0 && segments[start]?.data.kind !== 'user') start -= 1;
  let at = segments.length - 1;
  // What others have said since is not about its turn, and a note says nothing about any.
  const isOfTurn = ({ data }: Segment<ConversationEntry>): boolean =>
    runOf(data) === runId && data.kind !== 'task';
  while (at > start && !isOfTurn(segments[at] as Segment<ConversationEntry>)) at -= 1;
  const last = segments[at];
  if (!last || last.data.kind === 'answer' || last.data.kind === 'task') return state;
  if (last.data.cutOff) return state;
  const next = [...segments];
  next[at] = { ...last, data: { ...last.data, cutOff: { status, runId } } };
  const isOnPage = chatMessages({ segments: next.slice(start) }).some(
    (shown) => shown.role === 'assistant' && shown.runId === runId && shown.status === status,
  );
  return isOnPage ? { ...state, segments: next } : state;
}

/**
 * Whether the conversation went on after the step at `index`: the user has written, or its run has
 * said more. What the agent says in a run that nobody wrote for, such as a report, does not count.
 * Neither does a step with nothing to show, here as on the page.
 */
function wentOn({ segments }: ConversationState, index: number): boolean {
  const [step, ...later] = segments.slice(index).map(({ data }) => data);
  return later.some(
    (data) =>
      data.kind === 'user' || (runOf(data) === runOf(step as ConversationStep) && isShown(data)),
  );
}

/** Whether anything came of the message at `index`. */
const wasSeenTo = ({ segments }: ConversationState, index: number): boolean =>
  segments
    .slice(index)
    .some(({ data }) => (data.kind === 'user' ? data.cutOff !== undefined : isShown(data)));

/** Whether the run has said anything since the user wrote last. */
function hasSpoken({ segments }: ConversationState, runId: string): boolean {
  const from = segments.map(({ data }) => data.kind).lastIndexOf('user');
  return segments.slice(from + 1).some(({ data }) => runOf(data) === runId && isShown(data));
}

/** Nothing is left to decide about a call that has a result, or once the conversation went on. */
const isClosed = (
  state: ConversationState,
  index: number,
  { cutOff, results }: ConversationStep,
  toolCallId: string,
): boolean =>
  wentOn(state, index) ||
  cutOff !== undefined ||
  results.some((result) => result.toolCallId === toolCallId);

/** Once the conversation went on, such a call counts as refused: that is what the model was told. */
const isUndecided = ({ approvals }: ConversationStep, id: string): boolean =>
  approvals.some(({ toolCallId, decision }) => toolCallId === id && decision === undefined);

/** `state` with what a call came to, unless it has a result, or the user wrote instead of allowing it. */
const withResult = (
  state: ConversationState,
  result: ConversationStep['results'][number],
): ConversationState =>
  changeStepOf(state, result.toolCallId, (step, index) =>
    step.results.some(({ toolCallId }) => toolCallId === result.toolCallId) ||
    (isUndecided(step, result.toolCallId) && wentOn(state, index))
      ? step
      : { ...step, results: [...step.results, result] },
  );

type Place = 'runId' | 'contextId' | 'causationId' | 'number';
type Said = Omit<ConversationStep, Place> | Omit<typeof AnswerEntry.Type, Place>;

/**
 * `state` with what the model has `said`. The message `unread`, which it had not read for that, comes
 * after it, unless somebody has seen to that.
 */
function withSaid(
  state: ConversationState,
  { runId, contextId, causationId }: EventMeta,
  { messageId, unread }: { readonly messageId: string; readonly unread?: string },
  said: Said,
): ConversationState {
  const { segments } = state;
  const at = segments.findIndex(({ id }) => id === unread);
  const before = at < 0 || wasSeenTo(state, at) ? segments : segments.slice(0, at);
  const place = {
    runId,
    contextId,
    ...(causationId === undefined ? {} : { causationId }),
    number: callsSoFar(before, runId) + 1,
  };
  const entry = { id: messageId, data: { ...said, ...place } };
  return { ...state, segments: [...before, entry, ...segments.slice(before.length)] };
}

type ConversationFold<Name extends string> = SegmentedFold<
  Name,
  'context',
  ConversationEntry,
  string,
  'kind',
  | typeof UserMessage.name
  | typeof AssistantStep.name
  | typeof ToolFinished.name
  | typeof TaskFinished.name
  | typeof AssistantMessage.name
  | typeof ApprovalRequested.name
  | typeof ApprovalDecided.name
  | typeof RunFailed.name
  | typeof RunCancelled.name,
  ConversationState
>;

/** The runtime's events. All that counts here is that they came, and from which run. */
const RunFailed = defineEvent(RunEndName.failed, S.Unknown);
const RunCancelled = defineEvent(RunEndName.cancelled, S.Unknown);

/** An event that says what to do, as a `UserMessage` does in a chat. */
type Opening = AgentNetworkEventDef<string, (typeof UserMessage)['payload']>;

const defineConversation = <const Name extends string>(
  name: Name,
  opening: Opening = UserMessage,
): ConversationFold<Name> =>
  SegmentedFold.of<Name, typeof Entry, typeof S.String, 'kind'>(name as never, {
    data: Entry,
    summary: S.String,
    tag: 'kind',
  })
    .open(opening as typeof UserMessage, ({ meta, payload }) => ({
      id: idOf(meta),
      data: {
        kind: 'user',
        runId: meta.runId,
        contextId: meta.contextId,
        ...payload,
        ...(meta.sentAs === undefined ? {} : { sentAs: meta.sentAs }),
        ...(isQuestion(meta) ? { asked: true as const } : {}),
      },
    }))
    .on(AssistantStep, (state, { meta, payload: { messageId, unread, ...step } }) =>
      withSaid(
        state,
        meta,
        { messageId, unread },
        { kind: 'step', ...step, results: [], approvals: [] },
      ),
    )
    .on(ToolFinished, (state, { payload }) => withResult(state, payload))
    .on(TaskFinished, (state, { meta: { eventId, runId, contextId }, payload }) => {
      const { toolCallId, toolName } = payload;
      const begunAt = findCall(state.segments, toolCallId)?.index ?? -1;
      const isKnown = state.segments
        .slice(begunAt + 1)
        .some(({ data }) => data.kind === 'task' && data.toolCallId === toolCallId);
      if (isKnown) return state;
      // The turn may have been stopped before the call could say that it had begun it. The page has to
      // know. The model has read by then that the call was cut off, and reads the note after that.
      const cutOff = { output: INTERRUPTED, isError: true };
      const begun = { toolCallId, toolName, ...cutOff, background: true as const };
      const { segments, ...rest } = withResult(state, begun);
      const task: Segment<ConversationEntry> = {
        id: eventId ?? `task:${toolCallId}`,
        data: { kind: 'task', runId, contextId, number: callsSoFar(segments, runId), ...payload },
      };
      return { ...rest, segments: [...segments, task] };
    })
    .on(ApprovalRequested, (state, { payload }) =>
      payload.calls.reduce(
        (current, call) =>
          changeStepOf(current, call.toolCallId, (step, index) =>
            isClosed(state, index, step, call.toolCallId) ||
            step.approvals.some(({ toolCallId }) => toolCallId === call.toolCallId)
              ? step
              : { ...step, approvals: [...step.approvals, call] },
          ),
        state,
      ),
    )
    .on(ApprovalDecided, (state, { meta, payload: { toolCallId, ...decision } }) =>
      changeStepOf(state, toolCallId, (step, index) =>
        isClosed(state, index, step, toolCallId) || !isUndecided(step, toolCallId)
          ? step
          : {
              ...step,
              approvals: step.approvals.map((approval) =>
                approval.toolCallId === toolCallId ? { ...approval, decision } : approval,
              ),
              decidedBy: idOf(meta),
              // A run that is at work on something else does not go on with this turn.
              ...(runOf(step) === meta.runId || !hasSpoken(state, meta.runId)
                ? { decidedIn: meta.runId }
                : {}),
            },
      ),
    )
    .on(AssistantMessage, (state, { meta, payload: { messageId, unread, ...answer } }) => {
      const at = state.segments.findIndex(({ id, data }) => id === messageId && isSaid(data));
      const step = state.segments[at]?.data;
      if (step?.kind !== 'step') {
        return withSaid(state, meta, { messageId, unread }, { kind: 'answer', ...answer });
      }
      // The message that it was no answer for did not come: it is one after all.
      const { runId, contextId, causationId, number } = step;
      const place = { runId, contextId, ...(causationId === undefined ? {} : { causationId }) };
      const segments = [...state.segments];
      segments[at] = { id: messageId, data: { kind: 'answer', ...answer, ...place, number } };
      return { ...state, segments };
    })
    .on(RunFailed, (state, { meta }) => cutOffBy(state, meta.runId, 'failed'))
    .on(RunCancelled, (state, { meta }) => cutOffBy(state, meta.runId, 'cancelled'));

/**
 * The conversation of a chat, folded from its events: what the user wrote, each step of the model
 * with the results of its tool calls, the answers, and what came of tasks in the background.
 * `modelMessages` makes a request of it, `chatMessages` what a page shows.
 *
 * It is always whole: `LoopAgent` summarizes old turns for the model only. In an agent of your own,
 * `folds.conversation.compact(…)` replaces them here too, and `chatMessages` then starts later.
 */
export const Conversation: ConversationFold<'conversation'> = defineConversation('conversation');

/** What `LoopAgent` reads. Another fold, so that its compactions leave `Conversation` whole. */
export const ModelConversation: ConversationFold<'modelConversation'> =
  defineConversation('modelConversation');

/**
 * What the sub-agent `agent` reads: the event `task` begins it, not a message of a user. A network
 * takes no two different folds of one name, so it has the name of the agent in it.
 */
export const taskConversation = (agent: string, task: Opening): ConversationFold<string> =>
  defineConversation(['modelConversation', ...agent.split('-')].join('$'), task);
