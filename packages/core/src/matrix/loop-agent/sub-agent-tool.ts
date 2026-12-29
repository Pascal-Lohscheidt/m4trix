import { Schema as S } from 'effect';
import {
  AgentNetworkEvent,
  type AgentNetworkEventDef,
} from '../agent-network/agent-network-event.js';
import type { RunEndedError } from '../agent-network/run-errors.js';
import {
  type ChildEndedPayload,
  pickRunLimits,
  type RunLimitOptions,
} from '../agent-network/run-lifecycle.js';
import type { RunTimeouts } from '../agent-network/run-options.js';
import { pickTimeouts } from '../agent-network/run-starter.js';
import { AssistantMessage, AssistantStep, UserMessage } from '../chat/events.js';
import type { LayersFromDeps } from '../dependency-layer.js';
import { linkBehind } from '../invocation-link.js';
import { isTagged } from '../tagged.js';
import {
  type AnyToolDefinition,
  Tool,
  type ToolApprovalContext,
  type ToolDefinition,
} from '../tool.js';
import { asAnswer, executionError } from '../tool-errors.js';
import { type FinishedTask, inBackground } from './background.js';
import { DEFAULT_MAX_STEPS, makeLoopAgent } from './loop-agent.js';
import { textOf } from './model-step.js';
import type { AnyLayer, LoopAgentDeps, LoopAgentOptions, LoopAgentTools } from './options.js';
import { outputOf } from './typed-answer.js';

/** What the model gives a sub-agent to do. */
const Task = S.Struct({
  task: S.String.annotate({
    description: 'What to do, with everything it has to know for that',
  }),
});

/** What {@link subAgentTool} takes: the options of `LoopAgent.of`, and those of a tool and a run. */
export type SubAgentOptions<
  TLayer extends AnyLayer = never,
  TTools extends LoopAgentTools = [],
  TOutput extends S.Constraint = never,
> = LoopAgentOptions<TLayer, TTools, TOutput> & {
  /** What it is good at. The model that hands out the tasks goes by this. */
  readonly description: string;
  /** Whether a task is only begun when someone says yes: see `Tool#needsApproval`. */
  readonly needsApproval?:
    | boolean
    | ((
        input: { readonly task: string },
        ctx: ToolApprovalContext<LayersFromDeps<LoopAgentDeps<TLayer, TTools>>>,
      ) => boolean | Promise<boolean>);
  /**
   * The turn does not wait for it: the model is told at once that the task has begun, and what came
   * of it once it is over (see `subAgentTool`).
   */
  readonly background?: boolean;
} & RunTimeouts &
  RunLimitOptions;

/** The tool that {@link subAgentTool} makes. */
export type SubAgentTool<TDeps extends AnyLayer = never, TOutput = string> = ToolDefinition<
  { readonly task: string },
  TOutput,
  TDeps,
  AgentNetworkEventDef<string, (typeof UserMessage)['payload']>
>;

const ON_ITS_OWN =
  'This is an agent that works on its own and answers when it is done. It knows nothing of this ' +
  'conversation, so the task has to say it all: what is wanted, and what is known already. For ' +
  'tasks that do not need each other, call it several times at once.';

/** What the model reads as the result of a call that begins a task. */
export const HAS_BEGUN =
  'This has begun and goes on in the background. A note of the app will tell you what came of it. Do ' +
  'not wait for it, and do not begin it again: go on without it, or tell the user that it is on its way.';

const LATER = 'It may take a while: then it goes on in the background, and its answer comes later.';

/** For one whose conversation was deleted. */
const LOST_ANSWER = 'It is done, but its answer is not there any more.';

/** So many are remembered. The store has those before that, and those of other processes. */
const MOST_TASKS = 1_000;

/**
 * A loop agent that other agents hand tasks to, as a tool: for work that takes many steps of which
 * only the result matters, such as a search. The steps stay out of the conversation of the agent
 * that calls it, and it can have a model, a prompt and tools of its own.
 *
 * ```ts
 * const research = subAgentTool('research', {
 *   description: 'Looks into a question thoroughly and reports what it found',
 *   model: smallModel,
 *   system: 'You research …',
 *   tools: [webSearch],
 *   maxTokens: 200_000,
 * });
 * const support = LoopAgent.of('support', { model, tools: [findOrder, research] });
 * ```
 *
 * - The model sees one tool, whose input is a `task`. Every call is a run of its own (see `RunFn`)
 *   with a conversation of its own. The result is its answer: a text, or with `output` a value.
 * - **There is nothing to register.** A network that gets an agent with this tool adds the
 *   sub-agent, and that one's sub-agents. Their names are unique in the network, like all names.
 * - What it says goes to the channels of the agent that calls it, as far as these take it.
 * - When it stops early or fails, the model is told so, and what the sub-agent had said by then.
 * - **It cannot ask a person.** A tool of it that needs an approval does not run, and it is told
 *   so. With `needsApproval` you are asked about the task before it begins.
 * - **It has hooks of its own.** `beforeTool` of the agent that calls it decides about the task, not
 *   about what is done for it. Give both the same hooks where one rule is for both.
 * - It has the limits of the turn it is called in, and what it uses counts towards that one too.
 *   `maxTokens`, `maxCostUsd`, `maxDuration` and the like are limits of its own, for one task.
 * - When the server dies, the next one goes on with the task, as it does with the turn.
 * - For a page that shows what it does meanwhile, see `ChatToolPart.messages`.
 *
 * It also works for an agent you write yourself (`.tools([research])`), and behind `toolSearch` and
 * `codeTool` when they get a list of tools.
 *
 * **For work that takes minutes, set `background: true`.** The call begins a run that goes on by
 * itself (see `StartFn`), and the turn goes on without it. Once the task is over, the `LoopAgent`
 * that gave it out says so in the conversation (`TaskFinished`). The model reads that as a note of
 * the app and tells the user: in the turn that goes on, or in a run of its own when there is none.
 *
 * - While the user is asked for an approval, the note only waits: the model reads it after that.
 * - "Stop" ends the turn, not the task. To stop that, see `chat.stop({ toolCallId })`. The model does
 *   not speak up about a task that was stopped; it reads that with the next message.
 * - A page has to follow the conversation (`app.events`), not only the runs it has started, to see
 *   the end of a task. `ChatToolPart.background` says how it goes.
 * - The agent needs a network that is started: in `network.expose(...)` the call fails. When its
 *   server stops or dies, another one on the store goes on with the task. With `recovery: false`
 *   `app.stop()` ends it, and the next app on the store says so in the chat.
 * - Its limits are its own: a task does not count towards the turn it is begun in.
 * - Where nobody would hear of the end, the call waits as without this option: in another sub-agent,
 *   in a run that an agent has begun with `ctx.run`, in code (`codeTool`), and in an agent you write
 *   yourself.
 */
export function subAgentTool<
  TLayer extends AnyLayer = never,
  const TTools extends LoopAgentTools = [],
  TOutput extends S.Constraint = never,
>(
  name: string,
  options: SubAgentOptions<TLayer, TTools, TOutput>,
): SubAgentTool<
  // Written into a list of tools, it would take over the layers that the list may have at most.
  LoopAgentDeps<NoInfer<TLayer>, TTools>,
  [TOutput] extends [never] ? string : S.Schema.Type<TOutput>
> {
  // The agent and its runs each take what they know of these.
  const { description, needsApproval, background = false, ...both } = options;
  assertRunOptions(both, `subAgentTool(${JSON.stringify(name)})`);

  const task = AgentNetworkEvent.of(`chat.task.${name}`, UserMessage.payload);
  /** The tasks that it works on, and those nobody has been told of yet, by run. */
  const tasks = new Map<string, TaskSoFar>();
  const agent = makeLoopAgent(name, both as never, {
    task,
    onEmit: ({ name: event, payload, meta }) => {
      const own = tasks.get(meta.runId);
      if (own) hear(own, { name: event, payload });
    },
  });
  /** A task as its own conversation has it. */
  const taskIn = (events: ReadonlyArray<Said>): TaskSoFar => {
    const start = events.find(({ name }) => name === task.name);
    const input = start && { task: (start.payload as { readonly text: string }).text };
    const own: TaskSoFar = { input, steps: [] };
    for (const event of events) hear(own, event);
    return own;
  };
  const until = AssistantMessage;
  const begun = (input: TaskInput) => {
    const runId = crypto.randomUUID();
    const own: TaskSoFar = { input, steps: [] };
    tasks.set(runId, own);
    // What is told of a task may get lost, with a run that is stopped.
    const [oldest] = tasks.keys();
    if (tasks.size > MOST_TASKS && oldest !== undefined) tasks.delete(oldest);
    return { runId, own, event: task.make({ text: input.task }) };
  };
  /** What the tool returns for an answer. Throws an error that says why there is none. */
  const answerOf = (answer: Answer, own: TaskSoFar): unknown => {
    const { text, stopped } = answer;
    const reason = stopped && stoppedReason(stopped, options.maxSteps ?? DEFAULT_MAX_STEPS);
    if (options.output) {
      const value = outputOf(agent, answer);
      if (value !== undefined) return value;
    } else if (text.trim() !== '') {
      return reason ? endedEarly(reason, [text]) : text;
    }
    throw asAnswer(new Error(endedEarly(reason, [...own.steps, text])));
  };

  const tool = Tool.of({
    name,
    description: [description, ON_ITS_OWN, ...(background ? [LATER] : [])].join('\n\n'),
  })
    .input(Task)
    .output((options.output ?? S.String) as S.Schema<unknown>)
    .dependsOn(agent.getDependencyLayers())
    .emits([task])
    // A call that is made again goes on with the run that it had begun.
    .rerunAfterCrash(true);
  const rule = needsApproval === true ? undefined : needsApproval;
  const asking = needsApproval ? tool.needsApproval(rule as never) : tool;
  const waits = asking.define(async ({ input, run, toolCallId }) => {
    const { runId, own, event } = begun(input);
    /** With what it has said in a process that is gone. */
    const said = async (): Promise<TaskSoFar> => {
      const events = linkBehind(run)?.begunBefore(toolCallId);
      return events ? taskIn(await events) : own;
    };
    try {
      return answerOf(await run(event, { ...both, until, runId }), await said());
    } catch (error) {
      if (!isTagged<RunEndedError>(error, 'RunEndedError')) throw error;
      const { status, payload } = error.outcome;
      const why = failureOf({ status, ...payload }, await said());
      throw asAnswer(Object.assign(new Error(why), { cause: error }));
    } finally {
      tasks.delete(runId);
    }
  });
  const withAgent = (one: object) => ({ ...one, agents: [agent] }) as unknown as AnyToolDefinition;
  if (!background) return withAgent(waits) as never;

  const begins = tool.output(S.String).define(async ({ input, start }) => {
    const { runId, event } = begun(input);
    let begunAs: string | undefined;
    try {
      ({ runId: begunAs } = await start(event, { ...both, until, runId, detached: true }));
    } finally {
      // A process that is gone had begun it before, as another run: the store has what that said.
      if (begunAs !== runId) tasks.delete(runId);
    }
    return HAS_BEGUN;
  });
  return inBackground(withAgent(waits), withAgent(begins), {
    begunWith: task.name,
    resultOf: async (ended, events): Promise<FinishedTask> => {
      const isDone = ended.status === 'completed' && ended.result !== undefined;
      // Only the agent that is told at once gets it from the runtime.
      const told = ended.result?.payload as Answer | undefined;
      const heard = tasks.get(ended.runId);
      // Another process has gone on with it, so this one has not heard it all.
      const isPart = isDone && !told && !heard?.answer;
      const own = heard && !isPart ? heard : taskIn(await events());
      const failed = (error: unknown): FinishedTask => ({
        input: own.input,
        result: { ok: false, error: executionError(error) },
      });
      const without = (why: string): FinishedTask => failed(asAnswer(new Error(why)));
      const answer = told ?? own.answer;
      // Its process was gone right after the answer, and before the end of the run.
      const wasDone = ended.error?.kind === 'abandoned' && answer !== undefined;
      if (!isDone && !wasDone) return without(failureOf(ended, own));
      if (!answer) return without(LOST_ANSWER);
      try {
        return { input: own.input, result: { ok: true, output: answerOf(answer, own) } };
      } catch (error) {
        return failed(error);
      }
    },
    forget: ({ runId }) => void tasks.delete(runId),
  }) as never;
}

type TaskInput = typeof Task.Type;
type Answer = ReturnType<typeof AssistantMessage.make>['payload'];

/** A task, with what the sub-agent has said about it so far. */
type TaskSoFar = {
  readonly input: TaskInput | undefined;
  readonly steps: string[];
  answer?: Answer;
};

type Said = { readonly name: string; readonly payload: unknown };

/** Keeps what the event says of the task. */
function hear(own: TaskSoFar, { name, payload }: Said): void {
  if (name === AssistantStep.name) own.steps.push(textOf((payload as Answer).message));
  if (name === AssistantMessage.name) own.answer = payload as Answer;
}

/** What the model is told when a sub-agent did not get to a proper answer. */
function endedEarly(reason: string | undefined, texts: ReadonlyArray<string>): string {
  const had = texts.filter((text) => text.trim() !== '').join('\n\n');
  const what = had === '' ? 'without an answer' : `this is what it had: ${had}`;
  if (reason === undefined) return `It stopped ${had === '' ? '' : 'without an answer; '}${what}`;
  return `It stopped ${reason}${had === '' ? ', ' : '; '}${what}`;
}

/** The same, for a run that ended without an answer. */
function failureOf(ended: RunEnd, { steps, answer }: TaskSoFar): string {
  // The half sentence is in its conversation, too. After any other end it is nowhere.
  const texts = ended.status === 'cancelled' ? [...steps, answer?.text ?? ''] : steps;
  return endedEarly(failedReason(ended), texts);
}

type RunEnd = Pick<ChildEndedPayload, 'status' | 'error'>;

type Stopped = NonNullable<Answer['stopped']>;

const stoppedReason = (stopped: Stopped, maxSteps: number): string =>
  ({
    'max-steps': `after ${maxSteps} steps`,
    length: 'because its answer got too long',
    'content-filter': 'because its model declined to go on',
    cancelled: 'because it was cancelled',
  })[stopped];

/**
 * Why its run ended. Results of tools are for everyone in the chat, so an error does not get into
 * it: a provider may say things in one that are not for them. Traces and logs have it.
 */
function failedReason({ status, error }: RunEnd): string | undefined {
  if (status === 'completed') return undefined;
  if (status === 'cancelled') return 'because it was cancelled';
  if (!error) return 'because of an error';
  if (error.kind === 'max-duration') return 'because it took too long';
  if (error.kind !== 'limit-exceeded') return 'because of an error';
  if (error.limit === 'tokens') return `after it had used up its ${error.max} tokens`;
  if (error.limit === 'cost') return `after it had used up its ${error.max} USD`;
  return 'because it did too much';
}

/** Throws for limits and timeouts that are none, now instead of in the first call. */
function assertRunOptions(options: RunTimeouts & RunLimitOptions, where: string): void {
  pickRunLimits(options, where);
  pickTimeouts(options, where);
}
