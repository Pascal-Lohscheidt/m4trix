import type { Schema as S } from 'effect';
import { Agent } from '../agent.js';
import {
  AgentNetwork,
  type AgentNetworkSetupOptions,
  type AnyAgent,
} from '../agent-network/agent-network.js';
import type { AgentNetworkEventDef } from '../agent-network/agent-network-event.js';
import type { Envelope } from '../agent-network/envelope.js';
import { ChildRunEnded } from '../agent-network/child-run-ended.js';
import { ModelConversation, taskConversation } from '../chat/conversation.js';
import { decisionsWait } from '../chat/decisions-wait.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ConversationSummarized,
  MessageDiscarded,
  ModelRetried,
  ReasoningDelta,
  TaskFinished,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import type { AnyContextFold } from '../context/context-fold.js';
import type { DependencyLayerDef } from '../dependency-layer.js';
import { type InvocationLink, linkBehind } from '../invocation-link.js';
import type { ChatModel } from '../model/chat-model.js';
import { withRetry } from '../model/retry.js';
import type { AnyToolDefinition } from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import type { ToolSource } from '../tool-source.js';
import { listedTools } from '../tool-sources/inner-tools.js';
import { backgroundToolsOf } from './background.js';
import { untilStopped } from './last-words.js';
import type { LoopRun } from './loop-run.js';
import type { LoopAgentDeps, LoopAgentOptions, LoopAgentTools, LoopConfig } from './options.js';
import { runTurn } from './turn.js';
import { answerToolFor } from './typed-answer.js';

type AnyLayer = DependencyLayerDef<string, unknown, S.Constraint>;
type AnyLoopAgentOptions = Omit<
  LoopAgentOptions<never, LoopAgentTools, S.Constraint>,
  'dependsOn'
> & {
  readonly dependsOn?: ReadonlyArray<AnyLayer>;
};

/** An agent made with `LoopAgent.of`. Register it in a network like any other. */
export interface LoopAgent<TDeps extends AnyLayer = never, TOutput = never> extends AnyAgent {
  /** The layers its network has to provide: those of `dependsOn` and of its tools. */
  getDependencyLayers(): ReadonlyArray<TDeps>;
  /** The schema of its answers, if it has one (see `outputOf`). */
  readonly outputSchema: S.Schema<TOutput> | undefined;
}

export const DEFAULT_MAX_STEPS = 50;
const DEFAULT_CONTEXT_TOKENS = 100_000;

/**
 * A chat agent: a model that calls your tools until it has an answer. It listens to `UserMessage`
 * and `ApprovalDecided`, and speaks the other chat events. What it knows of a chat is the stored
 * conversation, so a turn that was cut off, by an error or by the user, does no harm to the next.
 * When the user stops it, what the model has said so far is its answer (`stopped: 'cancelled'`).
 * With `whenBusy: 'steer'` it reads what the user writes meanwhile before it asks the model again.
 *
 * ```ts
 * const support = LoopAgent.of('support', {
 *   model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
 *   system: 'You are the support agent of a book shop.',
 *   tools: [searchBooks, refund],
 * });
 * const network = LoopAgent.network(support);
 * ```
 */
export const LoopAgent = {
  /**
   * Makes the agent `name` (see `Agent.of`). Throws for options that can never work, such as two
   * tools of one name.
   */
  of<
    TLayer extends AnyLayer = never,
    const TTools extends LoopAgentTools = [],
    TOutput extends S.Constraint = never,
  >(
    name: string,
    options: LoopAgentOptions<TLayer, TTools, TOutput>,
  ): LoopAgent<LoopAgentDeps<TLayer, TTools>, S.Schema.Type<TOutput>> {
    return makeLoopAgent(name, options as unknown as AnyLoopAgentOptions) as never;
  },

  /**
   * A network with this agent on its main channel, for a chat that needs nothing else. A run is a
   * turn: it ends with an `AssistantMessage` or an `ApprovalRequested`, never at the usual limit of
   * events per run (`maxSteps` is there for that). With `whenBusy: 'interrupt'` only a `UserMessage`
   * stops a turn: an `ApprovalDecided` waits for its end. For more agents, register it in an
   * `AgentNetwork.setup` of your own, with `endsOn` for both events.
   */
  network<TDeps extends AnyLayer = never>(
    agent: LoopAgent<TDeps, unknown>,
    options: AgentNetworkSetupOptions = {},
  ): AgentNetwork<TDeps> {
    return AgentNetwork.dependsOn(agent.getDependencyLayers()).setup(
      ({ mainChannel, proxy, registerAgent, endsOn }) => {
        mainChannel.proxy(proxy.sse());
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
        endsOn(AssistantMessage);
        endsOn(ApprovalRequested);
      },
      {
        maxEvents: Number.POSITIVE_INFINITY,
        ...options,
        whenBusy: decisionsWait(options.whenBusy),
      },
    );
  },
};

/** What makes a loop agent work on the tasks of other agents, instead of in chats. */
export type TaskRole = {
  /** Brings the task. No other agent listens to it. */
  readonly task: AgentNetworkEventDef<string, (typeof UserMessage)['payload']>;
  /** Told of everything that the agent emits. */
  readonly onEmit: (event: Envelope) => void;
};

/** @internal The loop agent of `LoopAgent.of`, or of `subAgentTool` with a `role`. */
export function makeLoopAgent(
  name: string,
  options: AnyLoopAgentOptions,
  role?: TaskRole,
): LoopAgent<AnyLayer, unknown> {
  const { tools = [], dependsOn = [], emits = [], output, ...settings } = options;
  const listed: LoopAgentTools = typeof tools === 'function' ? [] : tools;
  const own = listed.filter(isTool);
  /** Tools of sources, as far as they are known: what they emit and bring has to be declared. */
  const behind = listedTools(listed.filter((tool) => !isTool(tool)));
  // A sub-agent waits for its own: nobody reads what it says after its answer.
  const background = backgroundToolsOf(role ? [] : listed);
  const config = {
    ...settings,
    name,
    maxSteps: options.maxSteps ?? DEFAULT_MAX_STEPS,
    contextTokens: options.contextTokens ?? DEFAULT_CONTEXT_TOKENS,
    retry: options.retry ?? {},
    sources: typeof tools === 'function' ? tools : listed.filter((tool) => !isTool(tool)),
    isSubAgent: role !== undefined,
    background,
    answerTool: output && answerToolFor(name, output),
    // Its functions want the layers of this agent: `dependsOn` makes sure that they are there.
  } as unknown as LoopConfig;
  assertOptions(config, own);

  const conversation = role ? taskConversation(name, role.task) : ModelConversation;
  // When nobody gets what it says, one warning is enough: that of the text.
  const progress = [
    ReasoningDelta,
    MessageDiscarded,
    ModelRetried,
    ConversationSummarized,
    ToolStarted,
  ];
  const spoken = [
    TextDelta,
    AssistantStep,
    ToolFinished,
    AssistantMessage,
    ...(role ? [] : [ApprovalRequested]),
    ...(background.size > 0 ? [TaskFinished] : []),
    ...emits,
    ...behind.flatMap(({ emitEvents }) => emitEvents),
  ];
  const heard = [UserMessage, ApprovalDecided, ...(background.size > 0 ? [ChildRunEnded] : [])];
  const agent = Agent.of(name)
    .listensTo<AgentNetworkEventDef<string, S.Constraint>>(role ? [role.task] : heard)
    // Who runs a sub-agent waits for it, so nobody else has to listen to what it says.
    .emits(spoken, { reply: role !== undefined })
    .emits(progress, { reply: true })
    .dependsOn(dependsOn)
    .tools(config.answerTool ? [...own, config.answerTool] : own)
    .folds([conversation as AnyContextFold as typeof ModelConversation])
    // What comes next is in the conversation (see `runTurn`), whoever has done the last step.
    .afterCrash('continue')
    .logic(async (given) => {
      const run = given as unknown as LoopRun & { folds: Record<string, LoopRun['conversation']> };
      const { triggerEvent } = run;
      const emit: LoopRun['emit'] = (event) => {
        run.emit(event);
        role?.onEmit({ ...event, meta: triggerEvent.meta });
      };
      try {
        const reading = run.folds[conversation.name] as LoopRun['conversation'];
        const {
          stored = async () => {},
          keepCall = async (_, { ready, work, say }) => {
            await ready;
            say(await work());
          },
          keptCall = () => undefined,
          isForgotten,
        }: Partial<InvocationLink> = linkBehind(given.emit) ?? {};
        const link = { stored, keepCall, keptCall, isForgotten };
        const turnRun = { ...run, ...link, emit, conversation: reading };
        await untilStopped(turnRun, (own) => runTurn(config, own));
      } catch (error) {
        // Whoever gave it the task waits for the end of the run, which `onAgentError` may leave out.
        if (role) given.fail(error);
        throw error;
      }
    })
    .produce();
  const agents = [...agent.getAgents(), ...behind.flatMap((tool) => tool.agents ?? [])];
  return Object.assign(agent, {
    outputSchema: output as S.Schema<unknown> | undefined,
    getAgents: () => [...new Set(agents)],
  });
}

const isTool = (tool: AnyToolDefinition | ToolSource): tool is AnyToolDefinition =>
  typeof tool !== 'function';

function assertOptions(
  { name, maxSteps, contextTokens, retry, model }: LoopConfig,
  tools: ReadonlyArray<AnyToolDefinition>,
): void {
  const refuse = (problem: string): RangeError => new RangeError(`LoopAgent "${name}": ${problem}`);
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw refuse(`maxSteps must be a whole number from 1; got ${maxSteps}.`);
  }
  if (!(contextTokens > 0)) {
    throw refuse(`contextTokens must be more than 0; got ${contextTokens}.`);
  }
  // Throws for what it cannot work with, now instead of in the first chat.
  if (retry !== false) withRetry(model as ChatModel, retry);

  const names = tools.map(({ schema }) => schema.name);
  const twice = names.find((tool, index) => names.indexOf(tool) !== index);
  const reason =
    twice !== undefined
      ? `two tools are named "${twice}": the model could not tell them apart.`
      : names.includes(ANSWER_TOOL_NAME) &&
        `the name "${ANSWER_TOOL_NAME}" is taken by the tool for typed answers.`;
  if (reason) throw new ToolDefinitionError(twice ?? ANSWER_TOOL_NAME, refuse(reason).message);
}
