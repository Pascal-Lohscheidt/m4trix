import type { Schema as S } from 'effect';
import { Agent } from '../agent.js';
import {
  AgentNetwork,
  type AgentNetworkSetupOptions,
  type AnyAgent,
} from '../agent-network/agent-network.js';
import { ModelConversation } from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  MessageDiscarded,
  ReasoningDelta,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import type { DependencyLayerDef } from '../dependency-layer.js';
import type { ChatModel } from '../model/chat-model.js';
import { withRetry } from '../model/retry.js';
import type { AnyToolDefinition } from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import type { ToolSource } from '../tool-source.js';
import type { LoopRun } from './loop-run.js';
import type { LoopAgentDeps, LoopAgentOptions, LoopAgentTools, LoopConfig } from './options.js';
import { runTurn } from './turn.js';
import { answerToolFor } from './typed-answer.js';

type AnyLayer = DependencyLayerDef<string, unknown, S.Constraint>;

/** An agent made with `LoopAgent.of`. Register it in a network like any other. */
export interface LoopAgent<TDeps extends AnyLayer = never, TOutput = never> extends AnyAgent {
  /** The layers its network has to provide: those of `dependsOn` and of its tools. */
  getDependencyLayers(): ReadonlyArray<TDeps>;
  /** The schema of its answers, if it has one (see `outputOf`). */
  readonly outputSchema: S.Schema<TOutput> | undefined;
}

const DEFAULT_MAX_STEPS = 50;
const DEFAULT_CONTEXT_TOKENS = 100_000;

/**
 * A chat agent: a model that calls your tools until it has an answer. It listens to `UserMessage`
 * and `ApprovalDecided`, and speaks the other chat events. What it knows of a chat is the stored
 * conversation, so a turn that was cut off, by an error or by the user, does no harm to the next.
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
    const { tools = [], dependsOn = [], output, ...settings } = options;
    const listed: LoopAgentTools = typeof tools === 'function' ? [] : tools;
    const own = listed.filter(isTool);
    const config = {
      ...settings,
      name,
      maxSteps: options.maxSteps ?? DEFAULT_MAX_STEPS,
      contextTokens: options.contextTokens ?? DEFAULT_CONTEXT_TOKENS,
      retry: options.retry ?? {},
      sources: typeof tools === 'function' ? tools : listed.filter((tool) => !isTool(tool)),
      answerTool: output && answerToolFor(name, output),
      // Its functions want the layers of this agent: `dependsOn` makes sure that they are there.
    } as unknown as LoopConfig;
    assertOptions(config, own);

    const agent = produced(
      Agent.of(name)
        .listensTo([UserMessage, ApprovalDecided])
        .emits([
          TextDelta,
          ReasoningDelta,
          MessageDiscarded,
          AssistantStep,
          ToolStarted,
          ToolFinished,
          AssistantMessage,
          ApprovalRequested,
        ])
        .dependsOn(dependsOn as ReadonlyArray<AnyLayer>)
        .tools(config.answerTool ? [...own, config.answerTool] : own)
        .folds([ModelConversation])
        .logic((run) => runTurn(config, run as unknown as LoopRun)),
    );
    return Object.assign(agent, { outputSchema: output }) as never;
  },

  /**
   * A network with this agent on its main channel, for a chat that needs nothing else. A run is a
   * turn: it ends with an `AssistantMessage` or an `ApprovalRequested`, never at the usual limit of
   * events per run (`maxSteps` is there for that). For more agents, register it in an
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
      { maxEvents: Number.POSITIVE_INFINITY, ...options },
    );
  },
};

const isTool = (tool: AnyToolDefinition | ToolSource): tool is AnyToolDefinition =>
  typeof tool !== 'function';

/** The one place that knows how an agent is finished. */
const produced = <T>(builder: { produce(params: Record<string, never>): T }): T =>
  builder.produce({});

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
