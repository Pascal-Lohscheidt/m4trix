import { Result } from 'effect';
import type { ConversationStep } from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import { ToolFinished, ToolStarted } from '../chat/events.js';
import { decodeWire } from '../json-codec.js';
import type { ModelToolCall } from '../model/chat-model.js';
import type { BoundTool, ToolSchema } from '../tool.js';
import type { LoopRun } from './loop-run.js';
import type { PendingCall } from './next-step.js';
import type {
  LoopAgentContext,
  LoopConfig,
  LoopFinishedToolCall,
  LoopToolCall,
  LoopToolResult,
} from './options.js';
import { changedResult, invalidJson, noSuchTool, refused, resultOf } from './tool-results.js';
import { readAnswer } from './typed-answer.js';

type Approval = ConversationStep['approvals'][number];

/** What to do about a call. */
type Plan =
  | { readonly kind: 'run'; readonly tool: BoundTool; readonly input: unknown }
  | { readonly kind: 'reply'; readonly result: LoopToolResult }
  | { readonly kind: 'ask'; readonly approval: Approval };

type ToolDecision = {
  readonly input?: unknown;
  readonly refuse?: string;
  readonly approval?: string;
};

/**
 * Runs the calls of a step, all at once, except for those someone has to approve first: these are
 * returned. Nothing runs before it is clear for all of them, so a hook that throws stops them all.
 */
export async function runCalls(
  config: LoopConfig,
  run: LoopRun,
  ctx: LoopAgentContext<never>,
  tools: ReadonlyArray<BoundTool>,
  calls: ReadonlyArray<PendingCall>,
): Promise<Approval[]> {
  const finish = ({ toolCallId, toolName }: ModelToolCall, result: LoopToolResult): void =>
    run.emit(ToolFinished.make({ toolCallId, toolName, ...result }));

  const planned = await Promise.all(
    calls.map(async (pending) => ({
      call: pending.call,
      plan: await planFor(config, ctx, tools, pending),
    })),
  );
  run.signal.throwIfAborted();
  await Promise.all(
    planned.map(async ({ call, plan }) => {
      if (plan.kind === 'ask') return;
      if (plan.kind === 'reply') return finish(call, plan.result);
      const { toolCallId, toolName } = call;
      run.emit(ToolStarted.make({ toolCallId, toolName }));
      // Whoever has to approve it did, or the tool said that nobody has to.
      const approved = { toolCallId, approved: true };
      const result = await plan.tool.executeForModel(plan.input, approved);
      const stored = resultOf(plan.tool.schema, result);
      const finished: LoopFinishedToolCall = {
        ...hookCall(call, plan.input),
        outputOf: ({ schema }) =>
          result.ok && schema.name === toolName ? (result.output as never) : undefined,
      };
      const changed = await config.afterTool?.(finished, stored, ctx);
      finish(call, changed ? changedResult(changed) : stored);
    }),
  );
  return planned.flatMap(({ plan }) => (plan.kind === 'ask' ? [plan.approval] : []));
}

async function planFor(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  tools: ReadonlyArray<BoundTool>,
  { call, approved }: PendingCall,
): Promise<Plan> {
  const { toolCallId, toolName, invalidInput } = call;
  const reply = (result: LoopToolResult): Plan => ({ kind: 'reply', result });

  if (config.answerTool && toolName === ANSWER_TOOL_NAME) {
    const answer = await readAnswer(config.answerTool, call);
    const problem =
      'problem' in answer ? answer.problem : 'call it again, alone, once you have all results.';
    return reply('problem' in answer ? { output: problem, isError: true } : refused(problem));
  }
  const tool = tools.find(({ schema }) => schema.name === toolName);
  if (!tool) return reply(noSuchTool(toolName, tools));
  if (invalidInput !== undefined) return reply(invalidJson());
  if (approved) return { kind: 'run', tool, input: approved.input };

  const decision: ToolDecision = (await config.beforeTool?.(hookCall(call, call.input), ctx)) ?? {};
  if (decision.refuse !== undefined) return reply(refused(decision.refuse));
  const input = 'input' in decision ? decision.input : call.input;
  // The tool tells the model what is wrong with an input. Nobody has to approve that.
  if (!isValid(tool.schema, input)) return { kind: 'run', tool, input };
  const reason = decision.approval;
  if (reason !== undefined || (await tool.needsApproval(input, { toolCallId }))) {
    const approval = { toolCallId, toolName, input, ...(reason === undefined ? {} : { reason }) };
    return { kind: 'ask', approval };
  }
  return { kind: 'run', tool, input };
}

const isValid = ({ input: schema }: ToolSchema, input: unknown): boolean =>
  Result.isSuccess(decodeWire(schema, input));

const hookCall = ({ toolCallId, toolName }: ModelToolCall, input: unknown): LoopToolCall => ({
  toolCallId,
  toolName,
  input,
  inputOf: ({ schema }) => {
    if (schema.name !== toolName) return undefined;
    const decoded = decodeWire(schema.input, input);
    return Result.isSuccess(decoded) ? (decoded.success as never) : undefined;
  },
});
