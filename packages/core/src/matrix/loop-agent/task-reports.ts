import { isReport } from '../agent-network/child-ended.js';
import { ChildRunEnded } from '../agent-network/child-run-ended.js';
import { readRunBeside } from '../agent-network/history.js';
import { type RunResult, resultOf } from '../agent-network/run-data.js';
import {
  abandonedOutcome,
  type ChildEndedPayload,
  type ChildStartedPayload,
  RunLifecycleEvent,
} from '../agent-network/run-lifecycle.js';
import type { ConversationState } from '../chat/conversation.js';
import { AssistantMessage, TaskFinished } from '../chat/events.js';
import type { BackgroundTool } from './background.js';
import { contextOf, type LoopEvent, type LoopRun } from './loop-run.js';
import type { LoopConfig } from './options.js';
import { type CallOutcome, lostOutcome } from './tool-results.js';
import { finishedCall } from './tool-runs.js';

/**
 * What the runtime tells an agent of its tasks in the background: that one is over, and what the
 * sub-agent answered. Only the agent gets the answer, so it says in the conversation what came of
 * the task (`TaskFinished`). The model reads that, and so does every run to come.
 */

/** A task of the agent that is over. */
export type EndedTask = {
  readonly id: string;
  readonly tool: BackgroundTool;
  readonly ended: ChildEndedPayload & { readonly toolCallId: string };
};

/** Somebody has stopped it. They know, so there is nothing that the model has to say about it. */
export const wasStopped = ({ ended }: EndedTask): boolean => ended.status === 'cancelled';

/** The task that `event` is about; `undefined` for one that the agent began in another way. */
function taskOf(
  { name: agent, background }: LoopConfig,
  event: Pick<LoopEvent, 'name' | 'payload'>,
): EndedTask | undefined {
  if (!isReport(event)) return undefined;
  const ended = event.payload as ChildEndedPayload;
  const { toolCallId, runId: id } = ended;
  const tool = background.get(ended.event);
  if (ended.agentId !== agent || toolCallId === undefined || !tool) return undefined;
  return { id, tool, ended: { ...ended, toolCallId } };
}

/** Tells what came of tasks, in one run. */
export type TaskTeller = {
  /**
   * Says it of the task that the run was begun for; `undefined` when it is none of the agent's, or
   * another run has said it: one that was stopped before it was done with that.
   */
  readonly tellTrigger: () => Promise<EndedTask | undefined>;
  /** Says it of all that are over by now. Returns those that are news. */
  readonly tellOthers: (conversation: ConversationState) => Promise<ReadonlyArray<EndedTask>>;
};

/**
 * `toldBefore`: the calls of the tasks that a process before this one has told of in the run. That is
 * not said again, but it is as new to the run as the others.
 */
export function taskTeller(
  config: LoopConfig,
  run: LoopRun,
  toldBefore: ReadonlySet<string> = new Set(),
): TaskTeller {
  const { inbox, history, triggerEvent, isForgotten } = run;
  /** The calls of the tasks that are no news any more: another run has told of them, or this one. */
  const told = new Set<string>();
  const isNews = ({ ended }: EndedTask): boolean => !told.has(ended.toolCallId);

  const waiting = (): EndedTask[] =>
    inbox.peek([ChildRunEnded]).flatMap((event) => taskOf(config, event) ?? []);

  /**
   * Those that the conversation knows to be over, and nobody has told of: the run that was begun for
   * it was stopped before that.
   */
  const readMissed = async (): Promise<ReadonlyArray<EndedTask>> => {
    const names: string[] = [ChildRunEnded.name, TaskFinished.name];
    if (isForgotten) names.push(RunLifecycleEvent.childStarted);
    const { events } = await history.context({ names });
    for (const { name, payload } of events) {
      const { toolCallId } = payload as Told;
      if (name === TaskFinished.name && !toldBefore.has(toolCallId)) told.add(toolCallId);
    }
    const ended = events.flatMap((event) => taskOf(config, event) ?? []).filter(isNews);
    if (!isForgotten) return ended;
    const forgotten = events
      .filter(({ name }) => name === RunLifecycleEvent.childStarted)
      .map(({ payload }) => payload as ChildStartedPayload)
      .filter(({ runId, toolCallId = '' }) => {
        const isKnown = told.has(toolCallId) || toldBefore.has(toolCallId);
        return !isKnown && !ended.some(({ id }) => id === runId) && isForgotten(runId);
      })
      .filter((started) => taskOf(config, asEnded(started)));
    const ends = await Promise.all(forgotten.map((started) => endOf(started, history)));
    return [...ended, ...ends.flatMap((event) => taskOf(config, event) ?? [])];
  };
  /** Once is enough: nobody else tells of a task while this run is at work. */
  let missed: ReturnType<typeof readMissed> | undefined;

  /**
   * Says what came of `tasks`, all at once and as soon as that is known of all: until then a run that
   * is stopped has said nothing, and the next one says it. `onKnown` is called right before.
   */
  const tell = async (
    tasks: () => ReadonlyArray<EndedTask>,
    read: () => Promise<ConversationState>,
    onKnown = (): void => {},
  ): Promise<ReadonlyArray<EndedTask>> => {
    const outcomes = new Map<string, Outcome>();
    const isLeft = ({ id, ended }: EndedTask): boolean =>
      !outcomes.has(id) && !toldBefore.has(ended.toolCallId);
    /** More may come while a hook is at work. */
    const next = () => tasks().filter(isLeft);
    for (let news = next(); news.length > 0; news = next()) {
      const known = await Promise.all(news.map((task) => outcomeOf(config, run, task, read)));
      run.signal.throwIfAborted();
      for (const [index, { id }] of news.entries()) outcomes.set(id, known[index] as Outcome);
    }
    const all = tasks();
    onKnown();
    for (const { id, tool, ended } of all) {
      const outcome = outcomes.get(id);
      if (outcome) run.emit(outcome.event);
      told.add(ended.toolCallId);
      tool.forget(ended);
    }
    const failed = [...outcomes.values()].find(({ failure }) => failure !== undefined);
    if (failed?.failure) throw failed.failure.error;
    return all;
  };

  return {
    tellTrigger: async () => {
      const task = taskOf(config, triggerEvent);
      if (!task) return undefined;
      missed ??= readMissed();
      await missed;
      const [news] = await tell(() => [task].filter(isNews), run.conversation);
      return news;
    },
    tellOthers: async (conversation) => {
      if (config.background.size === 0) return [];
      missed ??= readMissed();
      const before = await missed;
      const tasks = () => {
        const now = waiting();
        return [...before.filter(({ id }) => !now.some((task) => task.id === id)), ...now].filter(
          isNews,
        );
      };
      return tell(
        tasks,
        async () => conversation,
        // Those of others, too: this agent has nothing to do with them.
        () => void inbox.take([ChildRunEnded] as never),
      );
    },
  };
}

const asEnded = (
  started: ChildStartedPayload,
  end: Pick<ChildEndedPayload, 'status' | 'error' | 'result'> = { status: 'failed' },
) => ({ name: ChildRunEnded.name, payload: { ...started, ...end } });

/** The end of a run that nobody has told of, by its own log. Without one, it was cut off. */
async function endOf(started: ChildStartedPayload, history: object) {
  const events = await readRunBeside(history, started);
  const [end = abandonedOutcome() as RunResult] = events.flatMap((event) => resultOf(event) ?? []);
  const { error } = end.payload as Pick<ChildEndedPayload, 'error'>;
  const answer = events.find(({ name }) => name === AssistantMessage.name);
  return asEnded(started, {
    status: end.status,
    ...(error && { error }),
    ...(answer && {
      result: { name: answer.name, meta: { eventId: answer.meta.eventId as string } },
    }),
  });
}

type Told = ReturnType<typeof TaskFinished.make>['payload'];

type Outcome = {
  readonly event: ReturnType<typeof TaskFinished.make>;
  /** What a hook threw about it. It fails the run, but the task is over all the same. */
  readonly failure?: { readonly error: unknown };
};

/** For an agent without a hook, which is the only one to look at the conversation. */
const UNREAD: ConversationState = { segments: [] };

async function outcomeOf(
  config: LoopConfig,
  run: LoopRun,
  { tool, ended }: EndedTask,
  read: () => Promise<ConversationState>,
): Promise<Outcome> {
  const { toolCallId } = ended;
  const { schema } = tool;
  // The model reads of it in a note, which is a text.
  const finished = ({ content: _, ...result }: CallOutcome) =>
    TaskFinished.make({ toolCallId, toolName: schema.name, ...result });
  // When the store fails, so does this run, and the next one tells what came of the task.
  const { input, result } = await tool.resultOf(ended, () => readRunBeside(run.history, ended));
  try {
    const ctx = contextOf(run, config.afterTool ? await read() : UNREAD);
    const call = { toolCallId, tool: { schema }, input };
    return { event: finished(await finishedCall(config, ctx, call, result)) };
  } catch (error) {
    return { event: finished(lostOutcome()), failure: { error } };
  }
}
