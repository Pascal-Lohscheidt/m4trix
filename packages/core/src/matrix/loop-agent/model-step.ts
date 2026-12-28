import { type ConversationState, toolCallsOf } from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import { AssistantMessage, AssistantStep } from '../chat/events.js';
import { modelMessages, uniqueCallId } from '../chat/model-messages.js';
import { withoutReasoning } from '../chat/reasoning.js';
import type { ChatModel, ModelAssistantMessage, ModelRequest } from '../model/chat-model.js';
import type { ModelCompletion } from '../model/complete.js';
import { withRetry } from '../model/retry.js';
import type { AgentToolCollection, AnyToolDefinition } from '../tool.js';
import type { ToolJsonSchema } from '../tool-formatters.js';
import { fitToBudget } from './compaction.js';
import { contextOf, type LoopRun } from './loop-run.js';
import { streamAnswer } from './model-call.js';
import type { Turn } from './next-step.js';
import type { LoopAgentContext, LoopConfig } from './options.js';
import { ANSWER_INSTRUCTION, ANSWER_REMINDER, readAnswer } from './typed-answer.js';

/** For a conversation with tool calls when there are no tools now: some providers insist on one. */
const NO_TOOL: ToolJsonSchema = {
  name: 'none',
  description: 'There are no tools at the moment.',
  parameters: { type: 'object', properties: {} },
};

/** The tools of the agent, with what its sources say now. */
export async function toolsFor(
  config: LoopConfig,
  run: LoopRun,
  ctx: LoopAgentContext<never>,
): Promise<AgentToolCollection<AnyToolDefinition>> {
  const more = typeof config.sources === 'function' ? await config.sources(ctx) : config.sources;
  return run.tools.with(more, { messages: modelMessages(ctx.conversation, config) });
}

/** What a turn asks: the same in all of its steps. */
export type Asked = {
  readonly model: ChatModel;
  readonly summaryModel: ChatModel;
  readonly system: string;
};

export async function askedIn(config: LoopConfig, ctx: LoopAgentContext<never>): Promise<Asked> {
  const { model, summaryModel, system, retry, answerTool } = config;
  const answering = typeof model === 'function' ? await model(ctx) : model;
  const prompt = typeof system === 'function' ? await system(ctx) : system;
  const retrying = (one: ChatModel) => (retry === false ? one : withRetry(one, retry));
  return {
    model: retrying(answering),
    summaryModel: retrying(summaryModel ?? answering),
    system: joined(prompt, answerTool && ANSWER_INSTRUCTION),
  };
}

/** Calls the model for a turn and stores what it answered: a step, or the answer that ends it. */
export async function takeModelStep(
  config: LoopConfig,
  run: LoopRun,
  whole: ConversationState,
  turn: Turn,
  { model, summaryModel, system }: Asked,
  callsLeft: number,
): Promise<{ readonly hasEnded: boolean; readonly tools: AgentToolCollection<AnyToolDefinition> }> {
  const tools = await toolsFor(config, run, contextOf(run, turn.conversation));
  const schemas = tools.toJsonSchemas();
  const fixed = [system, schemas];
  const fitting = await fitToBudget(config, run, whole, turn, summaryModel, fixed);
  const ctx = contextOf(run, fitting.conversation);
  const messages = modelMessages(fitting.conversation, config);
  const request: ModelRequest = {
    ...systemOf(system, fitting.conversation),
    messages,
    // The tools stay as they are: they are the start of the request, which providers cache. An
    // answer that is given with a tool needs one, so there the model is only told.
    ...toolsOf(schemas, messages, callsLeft === 1 && !config.answerTool),
  };

  const changed = (await config.beforeModel?.(request, ctx)) ?? request;
  if ('answer' in changed) {
    const text = changed.answer;
    const messageId = crypto.randomUUID();
    const message = { role: 'assistant' as const, content: text };
    run.emit(AssistantMessage.make({ messageId, text, message }));
    return { hasEnded: true, tools };
  }
  const completion = await streamAnswer(run, model, changed);

  const edited = (await config.afterModel?.(completion.message, ctx)) ?? completion.message;
  const isEdited = edited !== completion.message;
  const hasEnded = await storeAnswer(config, run, {
    ...completion,
    // OpenAI would go by the ids next to the reasoning, and so by the answer before the change.
    message: withOwnCallIds(isEdited ? withoutReasoning(edited) : edited, whole),
    // The count is of no use when the next request will not start like this one.
    usage: fitting.isKept ? completion.usage : {},
    callsLeft,
    hasTools: schemas.length > 0,
  });
  return { hasEnded, tools };
}

const joined = (...texts: ReadonlyArray<string | undefined>): string =>
  texts.filter((text) => text !== undefined && text !== '').join('\n\n');

function systemOf(prompt: string, { summary }: ConversationState): Pick<ModelRequest, 'system'> {
  const system = joined(
    prompt,
    summary && `Summary of the conversation before the messages you see:\n${summary}`,
  );
  return system === '' ? {} : { system };
}

function toolsOf(
  schemas: ReadonlyArray<ToolJsonSchema>,
  messages: ModelRequest['messages'],
  mustAnswer: boolean,
): Pick<ModelRequest, 'tools' | 'toolChoice'> {
  if (schemas.length > 0) return { tools: schemas, ...(mustAnswer ? { toolChoice: 'none' } : {}) };
  const hasCalls = messages.some(({ role }) => role === 'tool');
  return hasCalls ? { tools: [NO_TOOL], toolChoice: 'none' } : {};
}

/** Providers may count their calls anew in every answer, or use characters that others refuse. */
function withOwnCallIds(
  message: ModelAssistantMessage,
  { segments }: ConversationState,
): ModelAssistantMessage {
  const taken = new Set(
    segments.flatMap(({ data }) =>
      data.kind === 'user' ? [] : toolCallsOf(data.message).map(({ toolCallId }) => toolCallId),
    ),
  );
  const content = partsOf(message).map((part) =>
    part.type === 'tool-call'
      ? { ...part, toolCallId: uniqueCallId(part.toolCallId, taken) }
      : part,
  );
  return { ...message, content };
}

type Answer = Pick<ModelCompletion, 'message' | 'finishReason' | 'usage'> & {
  readonly messageId: string;
  readonly callsLeft: number;
  readonly hasTools: boolean;
};

/** Stores what the model answered. Returns whether it ended the turn. */
async function storeAnswer(config: LoopConfig, run: LoopRun, answer: Answer): Promise<boolean> {
  const { messageId, message, finishReason, callsLeft } = answer;
  const { inputTokens, outputTokens = 0 } = answer.usage;
  const counted = inputTokens === undefined ? {} : { tokens: inputTokens + outputTokens };
  const calls = toolCallsOf(message);
  const [only] = calls.length === 1 ? calls : [];
  if (config.answerTool && only?.toolName === ANSWER_TOOL_NAME) {
    const read = await readAnswer(config.answerTool, only);
    if ('output' in read) {
      const { output } = read;
      const text = textOf(message);
      run.emit(AssistantMessage.make({ messageId, text, message, output, ...counted }));
      return true;
    }
  }

  const isLast = callsLeft === 1;
  const isCutOff = finishReason === 'length' || finishReason === 'content-filter';
  if (!isLast && (calls.length > 0 || (config.answerTool && !isCutOff))) {
    const isTold = config.answerTool && (calls.length === 0 || callsLeft === 2);
    const followUp = isTold ? { followUp: ANSWER_REMINDER } : {};
    run.emit(AssistantStep.make({ messageId, message, ...followUp, ...counted }));
    return false;
  }
  const stopped = isCutOff ? finishReason : isLast && answer.hasTools ? 'max-steps' : undefined;
  const final = calls.length > 0 ? withoutCalls(message) : message;
  const ending = { messageId, text: textOf(final), message: final, ...counted };
  run.emit(AssistantMessage.make({ ...ending, ...(stopped ? { stopped } : {}) }));
  return true;
}

const partsOf = ({ content }: ModelAssistantMessage) =>
  typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;

const textOf = (message: ModelAssistantMessage): string =>
  partsOf(message)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');

/** Calls in the last answer of a turn will not run. What was thought about them goes with them. */
function withoutCalls(message: ModelAssistantMessage): ModelAssistantMessage {
  const rest = withoutReasoning(message);
  return { ...rest, content: partsOf(rest).filter((part) => part.type !== 'tool-call') };
}
