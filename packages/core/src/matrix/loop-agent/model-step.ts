import { type ConversationState, toolCallsOf } from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import { AssistantMessage, AssistantStep, ModelRetried, ToolFinished } from '../chat/events.js';
import { withoutOlderFiles } from '../chat/left-out.js';
import { modelMessages } from '../chat/model-messages.js';
import type {
  ChatModel,
  ModelAssistantMessage,
  ModelMessage,
  ModelRequest,
} from '../model/chat-model.js';
import type { ModelCompletion } from '../model/complete.js';
import { isRefusedRequest } from '../model/provider-errors.js';
import { withoutReasoning } from '../model/reasoning.js';
import { type ModelRetry, withRetry } from '../model/retry.js';
import type { AgentToolCollection, AnyToolDefinition } from '../tool.js';
import type { ToolJsonSchema } from '../tool-formatters.js';
import { fitToBudget } from './compaction.js';
import { contextOf, type LoopRun } from './loop-run.js';
import { streamAnswer, withOwnCallIds } from './model-call.js';
import type { ReadTurn, Turn } from './next-step.js';
import type { LoopAgentContext, LoopConfig } from './options.js';
import { answeredTooLate } from './tool-results.js';
import { ANSWER_INSTRUCTION, ANSWER_REMINDER, readAnswer } from './typed-answer.js';
import { firstUnread, hasNews, takeNews, takeRead } from './unread.js';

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

export async function askedIn(
  config: LoopConfig,
  run: LoopRun,
  ctx: LoopAgentContext<never>,
): Promise<Asked> {
  const { model, summaryModel, system, answerTool } = config;
  const retry = config.retry === false ? { attempts: 1 } : config.retry;
  const onRetry = (failed: ModelRetry): void => {
    const { attempt, delayMs } = failed;
    run.emit(ModelRetried.make({ attempt, delayMs: Math.round(delayMs) }));
    retry.onRetry?.(failed);
  };
  const pick = async (one: typeof model) => (typeof one === 'function' ? one(ctx) : one);
  const answering = await pick(model);
  const summing = summaryModel ? await pick(summaryModel) : answering;
  const prompt = typeof system === 'function' ? await system(ctx) : system;
  const retrying = (one: ChatModel) => withRetry(one, { ...retry, onRetry });
  return {
    model: retrying(answering),
    summaryModel: retrying(summing),
    system: joined(prompt, answerTool && ANSWER_INSTRUCTION),
  };
}

/** Calls the model for a turn and stores what it answered: a step, or the answer that ends it. */
export async function takeModelStep(
  config: LoopConfig,
  run: LoopRun,
  turn: Turn,
  { model, summaryModel, system }: Asked,
  callsLeft: number,
): Promise<{ readonly hasEnded: boolean; readonly tools: AgentToolCollection<AnyToolDefinition> }> {
  const tools = await toolsFor(config, run, contextOf(run, turn.conversation));
  const schemas = tools.toJsonSchemas();
  const fitting = await fitToBudget(config, run, turn, summaryModel, [system, schemas]);
  const read = fitting.turn;

  const answer = await askModel(config, run, model, read.conversation, (messages) => ({
    ...(system === '' ? {} : { system }),
    messages,
    // The tools stay as they are: they are the start of the request, which providers cache. An
    // answer that is given with a tool needs one, so there the model is only told.
    ...toolsOf(schemas, messages, callsLeft === 1 && !config.answerTool),
  }));
  if ('byHook' in answer) {
    const text = answer.byHook;
    const message = { role: 'assistant' as const, content: text };
    const hasEnded = endTurn(run, read, { messageId: crypto.randomUUID(), text, message });
    return { hasEnded, tools };
  }
  const hasEnded = await storeAnswer(config, run, read, {
    ...answer,
    // The count is of no use when the next request will not start like this one.
    usage: fitting.isKept ? answer.usage : {},
    callsLeft,
    hasTools: schemas.length > 0,
    wasCutOff: newestOf(read)?.stopped === 'length',
  });
  return { hasEnded, tools };
}

type ModelAnswer = Pick<ModelCompletion, 'message' | 'finishReason' | 'usage'> & {
  readonly messageId: string;
  readonly leftOut?: 'reasoning' | 'files';
};

/**
 * What the model answers to the conversation, after the hooks; or what a hook answered in its place.
 *
 * A provider that refuses the request would refuse every one after it too. What it may refuse now,
 * although it took it before, are files: they became too many, or another model does not take them.
 * So those of earlier messages go. (`withRetry` has tried it without the reasoning by then.)
 */
async function askModel(
  config: LoopConfig,
  run: LoopRun,
  model: ChatModel,
  conversation: ConversationState,
  requestOf: (messages: ReadonlyArray<ModelMessage>) => ModelRequest,
): Promise<ModelAnswer | { readonly byHook: string }> {
  const ctx = contextOf(run, conversation);
  const request = requestOf(modelMessages(conversation, config));
  const changed = (await config.beforeModel?.(request, ctx)) ?? request;
  if ('answer' in changed) return { byHook: changed.answer };
  /** The message as it is stored: as the hook wants it. */
  const checked = async (message: ModelAssistantMessage): Promise<ModelAssistantMessage> => {
    const edited = (await config.afterModel?.(message, ctx)) ?? message;
    const isEdited = JSON.stringify(edited.content) !== JSON.stringify(message.content);
    const ids = new Set(toolCallsOf(message).map(({ toolCallId }) => toolCallId));
    // The provider would go by the reasoning and the ids, and so by the answer before the change.
    return withOwnCallIds(isEdited ? withoutReasoning(edited) : edited, ids);
  };

  let completion: Awaited<ReturnType<typeof streamAnswer>>;
  try {
    completion = await streamAnswer(run, model, changed, checked);
  } catch (error) {
    const less = isRefusedRequest(error) ? withoutOlderFiles(conversation) : undefined;
    if (!less) throw error;
    const answer = await askModel(config, run, model, less, requestOf).catch((again) => {
      throw isRefusedRequest(again) ? error : again;
    });
    return { ...answer, leftOut: 'files' };
  }
  const { messageId } = completion;
  const message = checked(completion.message);
  run.drafts(() => ({ messageId, message }));
  return { ...completion, message: await message };
}

const newestOf = ({ conversation: { segments } }: ReadTurn) => {
  const newest = segments[segments.length - 1]?.data;
  return newest?.kind === 'step' ? newest : undefined;
};

const joined = (...texts: ReadonlyArray<string | undefined>): string =>
  texts.filter((text) => text !== undefined && text !== '').join('\n\n');

function toolsOf(
  schemas: ReadonlyArray<ToolJsonSchema>,
  messages: ModelRequest['messages'],
  mustAnswer: boolean,
): Pick<ModelRequest, 'tools' | 'toolChoice'> {
  if (schemas.length > 0) return { tools: schemas, ...(mustAnswer ? { toolChoice: 'none' } : {}) };
  const hasCalls = messages.some(({ role }) => role === 'tool');
  return hasCalls ? { tools: [NO_TOOL], toolChoice: 'none' } : {};
}

type Answer = ModelAnswer & {
  readonly callsLeft: number;
  readonly hasTools: boolean;
  /** The answer before this one, in the same turn, broke off. */
  readonly wasCutOff: boolean;
};

/** Stores what the model answered. Returns whether it ended the turn. */
async function storeAnswer(
  config: LoopConfig,
  run: LoopRun,
  turn: ReadTurn,
  answer: Answer,
): Promise<boolean> {
  const { messageId, message, finishReason, callsLeft, leftOut } = answer;
  const { inputTokens, outputTokens = 0 } = answer.usage;
  const about = {
    messageId,
    ...(leftOut === undefined ? {} : { leftOut }),
    ...(inputTokens === undefined ? {} : { tokens: inputTokens + outputTokens }),
  };
  const calls = toolCallsOf(message);
  const [only] = calls.length === 1 ? calls : [];
  const isCutOff = finishReason === 'length';
  const isDeclined = finishReason === 'content-filter';
  // Half an answer may look like a whole one.
  if (config.answerTool && only?.toolName === ANSWER_TOOL_NAME && !isCutOff && !isDeclined) {
    const read = await readAnswer(config.answerTool, only);
    if ('output' in read) {
      const { output } = read;
      return endTurn(run, turn, { ...about, text: textOf(message), message, output });
    }
  }

  // An answer that broke off twice in a row would do so again.
  const isLast = callsLeft === 1 || isDeclined || (isCutOff && answer.wasCutOff);
  if (!isLast && (calls.length > 0 || (config.answerTool && !isCutOff))) {
    const isTold = config.answerTool && (calls.length === 0 || callsLeft === 2);
    const unread = firstUnread(run, turn);
    const more = {
      ...(isTold ? { followUp: ANSWER_REMINDER } : {}),
      ...(isCutOff ? { stopped: finishReason } : {}),
      ...(unread === undefined ? {} : { unread }),
    };
    run.emit(AssistantStep.make({ ...about, message, ...more }));
    return false;
  }
  const stopped =
    isCutOff || isDeclined ? finishReason : isLast && answer.hasTools ? 'max-steps' : undefined;
  const final = calls.length > 0 ? withoutCalls(message) : message;
  const ending = { ...about, text: textOf(final), message: final };
  return endTurn(run, turn, { ...ending, ...(stopped ? { stopped } : {}) });
}

/**
 * Ends the turn with `answer`, and returns `true`. When the user has written meanwhile, the answer is
 * a step, and the turn goes on with what they wrote.
 */
function endTurn(
  run: LoopRun,
  turn: ReadTurn,
  answer: ReturnType<typeof AssistantMessage.make>['payload'],
): boolean {
  const unread = firstUnread(run, turn);
  const place = unread === undefined ? {} : { unread };
  if (!hasNews(run, turn)) {
    takeRead(run);
    run.emit(AssistantMessage.make({ ...answer, ...place }));
    return true;
  }
  const { text: _, output, stopped, ...said } = answer;
  const isWhole = stopped !== 'length' && stopped !== 'content-filter';
  run.emit(AssistantStep.make({ ...said, ...place, ...(isWhole ? {} : { stopped }) }));
  // A typed answer is a call, and that needs a result.
  for (const { toolCallId, toolName } of output === undefined ? [] : toolCallsOf(said.message)) {
    run.emit(ToolFinished.make({ toolCallId, toolName, ...answeredTooLate() }));
  }
  // At once, so that nobody can take the message back in between.
  takeNews(run, turn);
  return false;
}

export const partsOf = ({ content }: ModelAssistantMessage) =>
  typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;

export const textOf = (message: ModelAssistantMessage): string =>
  partsOf(message)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');

/** Calls in the last answer of a turn will not run. What was thought about them goes with them. */
function withoutCalls(message: ModelAssistantMessage): ModelAssistantMessage {
  const rest = withoutReasoning(message);
  return { ...rest, content: partsOf(rest).filter((part) => part.type !== 'tool-call') };
}
