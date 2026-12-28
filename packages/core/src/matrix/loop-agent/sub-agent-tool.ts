import { Schema as S } from 'effect';
import {
  AgentNetworkEvent,
  type AgentNetworkEventDef,
} from '../agent-network/agent-network-event.js';
import { RunEndedError } from '../agent-network/run-errors.js';
import { pickRunLimits, type RunLimitOptions } from '../agent-network/run-lifecycle.js';
import type { RunTimeouts } from '../agent-network/run-options.js';
import { pickTimeouts } from '../agent-network/run-starter.js';
import { AssistantMessage, AssistantStep, UserMessage } from '../chat/events.js';
import type { LayersFromDeps } from '../dependency-layer.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { Tool, type ToolApprovalContext, type ToolDefinition } from '../tool.js';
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
  readonly needsApproval?: (
    input: { readonly task: string },
    ctx: ToolApprovalContext<LayersFromDeps<LoopAgentDeps<TLayer, TTools>>>,
  ) => boolean | Promise<boolean>;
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
 * - For a page that shows what it does meanwhile, see `ChatToolPart.messages`.
 *
 * It also works for an agent you write yourself (`.tools([research])`), and behind `toolSearch` and
 * `codeTool` when they get a list of tools.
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
  const { description, needsApproval, ...both } = options;
  assertRunOptions(both, `subAgentTool(${JSON.stringify(name)})`);

  const task = AgentNetworkEvent.of(`chat.task.${name}`, UserMessage.payload);
  /** What the sub-agent has said so far on each task that it works on, by run. */
  const said = new Map<string, { readonly steps: string[]; answer: string }>();
  const agent = makeLoopAgent(name, both as never, {
    task,
    onEmit: ({ name: event, payload, meta }) => {
      const own = said.get(meta.runId);
      const { message } = payload as { message: ModelAssistantMessage };
      if (event === AssistantStep.name) own?.steps.push(textOf(message));
      if (event === AssistantMessage.name && own) own.answer = textOf(message);
    },
  });

  const tool = Tool.of({ name, description: `${description}\n\n${ON_ITS_OWN}` })
    .input(Task)
    .output((options.output ?? S.String) as S.Schema<unknown>)
    .dependsOn(agent.getDependencyLayers())
    .emits([task]);
  const asking = needsApproval ? tool.needsApproval(needsApproval as never) : tool;
  const definition = asking.define(async ({ input, run }) => {
    const runId = crypto.randomUUID();
    const own = { steps: [] as string[], answer: '' };
    said.set(runId, own);
    try {
      const until = AssistantMessage;
      const answer = await run(task.make({ text: input.task }), { ...both, until, runId });
      const { text, stopped } = answer;
      const reason = stopped && stoppedReason(stopped, options.maxSteps ?? DEFAULT_MAX_STEPS);
      if (options.output) {
        const value = outputOf(agent, answer);
        if (value !== undefined) return value;
      } else if (text.trim() !== '') {
        return reason ? endedEarly(reason, [text]) : text;
      }
      throw new Error(endedEarly(reason, [...own.steps, text]));
    } catch (error) {
      if (!(error instanceof RunEndedError)) throw error;
      // The half sentence is in its conversation, too. After any other end it is nowhere.
      const wasStopped = error.outcome.status === 'cancelled';
      const texts = wasStopped ? [...own.steps, own.answer] : own.steps;
      throw Object.assign(new Error(endedEarly(failedReason(error), texts)), { cause: error });
    } finally {
      said.delete(runId);
    }
  });
  return { ...definition, agents: [agent] } as never;
}

/** What the model is told when a sub-agent did not get to a proper answer. */
function endedEarly(reason: string | undefined, texts: ReadonlyArray<string>): string {
  const had = texts.filter((text) => text.trim() !== '').join('\n\n');
  const what = had === '' ? 'without an answer' : `this is what it had: ${had}`;
  if (reason === undefined) return `It stopped ${had === '' ? '' : 'without an answer; '}${what}`;
  return `It stopped ${reason}${had === '' ? ', ' : '; '}${what}`;
}

type Stopped = NonNullable<ReturnType<typeof AssistantMessage.make>['payload']['stopped']>;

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
function failedReason({ outcome }: RunEndedError): string | undefined {
  if (outcome.status === 'completed') return undefined;
  if (outcome.status === 'cancelled') return 'because it was cancelled';
  const { error } = outcome.payload;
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
