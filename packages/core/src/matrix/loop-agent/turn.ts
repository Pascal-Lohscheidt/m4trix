import { ChildRunEnded } from '../agent-network/child-run-ended.js';
import type { ConversationState, ConversationStep } from '../chat/conversation.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import type { AgentToolCollection, AnyToolDefinition } from '../tool.js';
import { contextOf, type LoopRun } from './loop-run.js';
import { type Asked, askedIn, takeModelStep, textOf, toolsFor } from './model-step.js';
import {
  type DoneBefore,
  doneIn,
  isOver,
  nextStep,
  type Trigger,
  type Turn,
  turnOf,
} from './next-step.js';
import type { LoopConfig } from './options.js';
import { runCalls } from './run-calls.js';
import { taskTeller, wasStopped } from './task-reports.js';
import { neverAsked } from './tool-results.js';
import { LoopAgentOutputError } from './typed-answer.js';
import { firstUnread, takeNews, takeRead } from './unread.js';

/**
 * Does what the conversation says comes next, until the turn has ended. It remembers nothing
 * itself: what a new invocation has to know to go on is in the events.
 */
export async function runTurn(config: LoopConfig, run: LoopRun): Promise<void> {
  /** Those the model was offered last. A new invocation asks for them again. */
  let tools: AgentToolCollection<AnyToolDefinition> | undefined;
  /** Asked for once, so that the requests of a turn all start alike. */
  let asked: Asked | undefined;
  const ran = new Set<string>();
  const { name } = run.triggerEvent;
  const event = triggerOf(run.triggerEvent);
  /** What a process that is gone has done for the same event. */
  const before = await doneBefore(config, run, event);
  const { tellTrigger, tellOthers } = taskTeller(config, run, before?.told);
  const isReport = name === ChildRunEnded.name;
  const ended = isReport ? await tellTrigger() : undefined;
  // Something else that the agent has begun is over.
  if (isReport && !ended) return;
  const trigger = { ...event, ...(ended && { task: ended.ended.toolCallId }) };
  /** What is new to the user, if anything: they know of a task that they have stopped. */
  let hasNews = !ended || !wasStopped(ended);
  /** A decision may leave nothing to do from the start; a message or a task never does. */
  let isExpected = !isReport && name !== ApprovalDecided.name;

  while (true) {
    const conversation = await run.conversation();
    if (before && isOver(conversation, trigger, before)) return;
    const turn = turnOf(conversation, trigger);
    if (!turn && isExpected) throw new Error(lostTurn(config.name));
    // It has not decided about anything. The run may be there for something else, though.
    if (!turn && trigger.decides !== undefined) {
      return hasMessages(run, conversation) ? undefined : run.complete();
    }
    isExpected ||= turn !== undefined;
    const next = nextStep(turn, config.maxSteps, before?.begun);
    // Before the model is asked, or the run ends. Calls have their results first.
    if (turn && next.kind === 'call-model') {
      const told = await tellOthers(turn.conversation);
      hasNews ||= told.some((task) => !wasStopped(task));
      if (told.length > 0) continue;
    }
    if (next.kind !== 'run-calls' && takeNews(run, turn)) {
      hasNews = true;
      continue;
    }
    if (!turn || next.kind === 'nothing' || !hasNews) {
      // The run of a report ends once nobody has anything to do. That of a decision waits for more.
      return isReport ? undefined : run.complete();
    }

    if (next.kind === 'give-up') throw new LoopAgentOutputError(config.name, next.problem);
    if (next.kind === 'ask') return run.emit(ApprovalRequested.make({ calls: next.calls }));
    if (next.kind === 'answer') return run.emit(answerOf(next));
    if (next.kind === 'run-calls') {
      for (const { call } of next.calls) {
        // Better no answer than a tool that runs over and over.
        if (ran.has(call.toolCallId)) throw new Error(lostResult(config.name, call.toolName));
        ran.add(call.toolCallId);
      }
      const ctx = contextOf(run, turn.conversation);
      tools ??= await toolsFor(config, run, ctx);
      const calls = await runCalls(config, run, ctx, tools.toTools(), next.calls);
      if (calls.length === 0) continue;
      if (!hasUnread(run, turn)) {
        takeRead(run);
        return run.emit(ApprovalRequested.make({ calls }));
      }
      for (const { toolCallId, toolName } of calls) {
        run.emit(ToolFinished.make({ toolCallId, toolName, ...neverAsked() }));
      }
    } else {
      asked ??= await askedIn(config, run, contextOf(run, turn.conversation));
      const { callsLeft } = next;
      const step = await takeModelStep(config, run, turn, asked, callsLeft);
      if (step.hasEnded) return;
      tools = step.tools;
    }
  }
}

const triggerOf = ({ name, meta, payload }: LoopRun['triggerEvent']): Trigger => ({
  ...meta,
  ...(name === ApprovalDecided.name && {
    decides: (payload as ReturnType<typeof ApprovalDecided.make>['payload']).toolCallId,
  }),
});

const doneBefore = async (
  { name: agent }: LoopConfig,
  { attempt, history }: LoopRun,
  trigger: Trigger,
): Promise<DoneBefore | undefined> =>
  attempt > 1 ? doneIn(await history.run(), { agent, trigger }) : undefined;

/** A step that was the answer, as such. It keeps its id, so it is there once. */
const answerOf = ({ messageId, step }: { messageId: string; step: ConversationStep }) => {
  const { message, stopped, leftOut, tokens } = step;
  return AssistantMessage.make({
    messageId,
    text: textOf(message),
    message,
    ...(stopped === undefined ? {} : { stopped }),
    ...(leftOut === undefined ? {} : { leftOut }),
    ...(tokens === undefined ? {} : { tokens }),
  });
};

/** Whether the user has written in the run, so that this agent has answered, or does so next. */
const hasMessages = ({ inbox, triggerEvent }: LoopRun, { segments }: ConversationState): boolean =>
  inbox.peek([UserMessage]).length > 0 ||
  segments.some(({ data }) => data.kind === 'user' && data.runId === triggerEvent.meta.runId);

/** Whether the user has written since the model was asked last. */
const hasUnread = (run: LoopRun, turn: Turn): boolean => {
  const { segments } = turn.conversation;
  const isNewest = segments[segments.length - 1]?.data.kind === 'user';
  return isNewest || firstUnread(run, turn) !== undefined;
};

const lostTurn = (agent: string): string =>
  `LoopAgent "${agent}": another run had to summarize the conversation, and this turn with it.`;

const lostResult = (agent: string, tool: string): string =>
  `LoopAgent "${agent}": the result of the tool "${tool}" did not get into the conversation.`;
