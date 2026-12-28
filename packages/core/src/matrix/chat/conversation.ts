import { Schema as S } from 'effect';
import {
  type AgentNetworkEventDef,
  defineEvent,
  type EventMeta,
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
  cutOff,
});

const StepEntry = S.Struct({
  kind: S.Literal('step'),
  runId: S.String,
  contextId: S.String,
  /** Which step of its turn it is, from 1. A summary may have replaced those before it. */
  number: S.Number,
  message: AssistantContent,
  followUp: S.optional(S.String),
  stopped: S.optional(S.Literal('length')),
  leftOut: S.optional(LeftOut),
  tokens: S.optional(S.Number),
  /** In the order they came. */
  results: S.Array(
    S.Struct({
      toolCallId: S.String,
      toolName: S.String,
      output: S.Unknown,
      isError: S.optional(S.Boolean),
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
  message: AssistantContent,
  text: S.String,
  output: S.optional(S.Unknown),
  stopped: S.optional(Stopped),
  leftOut: S.optional(LeftOut),
  tokens: S.optional(S.Number),
});

const Entry = S.Union([UserEntry, StepEntry, AnswerEntry]);

/** One unit of a conversation: a user message, a step with all its results, or an answer. */
export type ConversationEntry = typeof Entry.Type;
export type ConversationStep = typeof StepEntry.Type;
/** What folding a `Conversation` gives: its entries, after the summary of what came before them. */
export type ConversationState = SegmentedState<ConversationEntry, string>;
type Segments = ReadonlyArray<Segment<ConversationEntry>>;

/** A call as it is stored: under an id of its own, next to the one of the provider. */
export type StoredToolCall = ModelToolCall & { readonly providerCallId?: string };

export const toolCallsOf = (message: ModelAssistantMessage): ReadonlyArray<StoredToolCall> =>
  typeof message.content === 'string'
    ? []
    : message.content.filter((part): part is StoredToolCall => part.type === 'tool-call');

/**
 * How many steps the turn that the run `runId` works on has. A run that a decision started goes on
 * with the turn of the run before it.
 */
export function stepsSoFar(segments: Segments, runId: string): number {
  const own = findNewestStep(segments, (step) => step.runId === runId);
  if (own) return own.step.number;
  const isNewTurn = segments.some(({ data }) => data.runId === runId);
  const newest = segments[segments.length - 1]?.data;
  return !isNewTurn && newest?.kind === 'step' ? newest.number : 0;
}

function findNewestStep(
  segments: Segments,
  matches: (step: ConversationStep) => boolean,
): { readonly step: ConversationStep; readonly index: number } | undefined {
  for (let index = segments.length - 1; index >= 0; index--) {
    const step = segments[index]?.data;
    if (step?.kind === 'step' && matches(step)) return { step, index };
  }
  return undefined;
}

/** `state` with `change` applied to the newest step that made the call; as it was without one. */
function changeStepOf(
  state: ConversationState,
  toolCallId: string,
  change: (step: ConversationStep, index: number) => ConversationStep,
): ConversationState {
  const found = findNewestStep(state.segments, ({ message }) =>
    toolCallsOf(message).some((call) => call.toolCallId === toolCallId),
  );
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
 * `state` with a note at its last entry that the run did not get further, if that run was the one
 * at work. What the page says about it decides, so that a chat looks the same when it is loaded.
 */
function cutOffBy(
  state: ConversationState,
  runId: string,
  status: 'failed' | 'cancelled',
): ConversationState {
  const { segments } = state;
  const last = segments[segments.length - 1];
  if (!last || last.data.kind === 'answer' || last.data.cutOff) return state;
  let start = segments.length - 1;
  while (start > 0 && segments[start]?.data.kind !== 'user') start -= 1;
  const cut = { ...last, data: { ...last.data, cutOff: { status, runId } } };
  const turn = chatMessages({ segments: [...segments.slice(start, -1), cut] });
  const shown = turn[turn.length - 1];
  return shown?.role === 'assistant' && shown.status === status
    ? { ...state, segments: [...segments.slice(0, -1), cut] }
    : state;
}

/**
 * Whether the conversation went on after the step at `index`. A step with nothing to show says
 * nothing about those before it, here as on the page.
 */
const wentOn = ({ segments }: ConversationState, index: number): boolean =>
  segments
    .slice(index + 1)
    .some(
      ({ data }) => data.kind !== 'step' || data.cutOff !== undefined || !isSilent(data.message),
    );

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

type ConversationFold<Name extends string> = SegmentedFold<
  Name,
  'context',
  ConversationEntry,
  string,
  'kind',
  | typeof UserMessage.name
  | typeof AssistantStep.name
  | typeof ToolFinished.name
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
      data: { kind: 'user', runId: meta.runId, contextId: meta.contextId, ...payload },
    }))
    .on(
      AssistantStep,
      (state, { meta: { runId, contextId }, payload: { messageId, ...step } }) => ({
        ...state,
        segments: [
          ...state.segments,
          {
            id: messageId,
            data: {
              kind: 'step',
              runId,
              contextId,
              number: stepsSoFar(state.segments, runId) + 1,
              ...step,
              results: [],
              approvals: [],
            },
          },
        ],
      }),
    )
    .on(ToolFinished, (state, { payload }) =>
      changeStepOf(state, payload.toolCallId, (step, index) =>
        step.results.some(({ toolCallId }) => toolCallId === payload.toolCallId) ||
        (isUndecided(step, payload.toolCallId) && wentOn(state, index))
          ? step
          : { ...step, results: [...step.results, payload] },
      ),
    )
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
              decidedIn: meta.runId,
            },
      ),
    )
    .open(AssistantMessage, ({ meta, payload: { messageId, ...answer } }) => ({
      id: messageId,
      data: { kind: 'answer', runId: meta.runId, contextId: meta.contextId, ...answer },
    }))
    .on(RunFailed, (state, { meta }) => cutOffBy(state, meta.runId, 'failed'))
    .on(RunCancelled, (state, { meta }) => cutOffBy(state, meta.runId, 'cancelled'));

/**
 * The conversation of a chat, folded from its events: what the user wrote, each step of the model
 * with the results of its tool calls, and the answers. `modelMessages` makes a request of it,
 * `chatMessages` what a page shows.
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
