import { Result } from 'effect';
import { isSameJson } from '../agent-network/same-json.js';
import { storedPayloadOf } from '../agent-network/stored-payload.js';
import type { ConversationStep } from '../chat/conversation.js';
import { inputOf } from '../chat/typed-parts.js';
import { decodeWire } from '../json-codec.js';
import type { BoundTool, ToolSchema } from '../tool.js';
import { describeCause, errorOf, type ToolModelResult } from '../tool-errors.js';
import { cannotAsk, innerCallsOf, type RunInnerTool } from '../tool-sources/inner-tools.js';
import { beginnerOf } from './background.js';
import type { LoopAgentContext, LoopConfig, LoopToolCall } from './options.js';
import { type CallOutcome, changedResult, nobodyToAsk, refused, resultOf } from './tool-results.js';

/** A call of a tool, by the model or by code that the model wrote. */
export type ToolRun = {
  readonly toolCallId: string;
  readonly tool: BoundTool;
  readonly input: unknown;
};

export type Approval = ConversationStep['approvals'][number];

/** What to do about a call. */
export type Plan =
  | { readonly kind: 'run'; readonly run: ToolRun }
  | { readonly kind: 'reply'; readonly toolName: string; readonly result: CallOutcome }
  | { readonly kind: 'ask'; readonly approval: Approval };

type ToolDecision = {
  readonly input?: unknown;
  readonly block?: string;
  readonly needsApproval?: string;
};

/** The call that a call comes down to: tools that only pass one on do not count. */
export function innermost(run: ToolRun): ToolRun {
  const inner = innerCallsOf(run.tool)?.passedOn(run.input);
  return inner ? innermost({ ...run, ...inner }) : run;
}

/** Whether a call may run: `beforeTool` has a say, then the tool. */
export async function planRun(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  asked: ToolRun,
): Promise<Plan> {
  const { toolCallId, tool } = asked;
  const { name: toolName } = tool.schema;
  const decision: ToolDecision = (await config.beforeTool?.(hookCall(asked), ctx)) ?? {};
  if (decision.block !== undefined) {
    return { kind: 'reply', toolName, result: refused(decision.block) };
  }
  const input = 'input' in decision ? decision.input : asked.input;
  const plan: Plan = { kind: 'run', run: { toolCallId, tool, input } };
  // The tool tells the model what is wrong with an input. Nobody has to approve that.
  if (!isValid(tool.schema, input)) return plan;
  const reason = decision.needsApproval;
  if (reason === undefined && !(await tool.needsApproval(input, { toolCallId }))) return plan;
  if (config.isSubAgent) return { kind: 'reply', toolName, result: nobodyToAsk(toolName) };
  const shown = shownInput(tool.schema, input);
  const why = reason === undefined ? {} : { reason };
  return { kind: 'ask', approval: { toolCallId, toolName, input: shown, ...why } };
}

/**
 * The input of a call as a person sees it who has to approve it: as the tool gets it, without what it
 * does not take and with what it adds. One that cannot be written like that is shown as it came.
 */
function shownInput({ input: schema }: ToolSchema, input: unknown): unknown {
  const written = (json: unknown) =>
    Result.flatMap(decodeWire(schema, json), (value) => storedPayloadOf(schema, value));
  const once = written(input);
  if (Result.isFailure(once)) return input;
  const again = written(once.success);
  return Result.isSuccess(again) && isSameJson(again.success, once.success) ? once.success : input;
}

/** Whether the tool still gets what a person has approved: the app may have a new version since. */
export const isAsApproved = (schema: ToolSchema, input: unknown): boolean =>
  isValid(schema, input) && isSameJson(shownInput(schema, input), input);

/** What a call came to. With `background` it has only begun a task: the result of that comes later. */
type CallResult = CallOutcome & { readonly background?: true };

/**
 * Runs a call that may run. Gives the result as the model gets it. `codeSignal` is for a call from
 * code: it ends with that, and the code gets the result of a task, not that it has begun.
 */
export async function runTool(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  run: ToolRun,
  codeSignal?: AbortSignal,
): Promise<CallResult> {
  const { toolCallId, tool, input } = run;
  // Whoever has to approve it did, or the tool said that nobody has to.
  const options = { toolCallId, signal: codeSignal, approved: true };
  const beginner = codeSignal ? undefined : beginnerOf(tool, config.background, ctx.contextId);
  if (beginner) {
    const begun = await beginner.executeForModel(input, options);
    return begun.ok
      ? { output: begun.output, background: true }
      : finishedCall(config, ctx, run, begun);
  }
  /** What hooks threw about calls from code. It fails the run, also when the code caught it. */
  const failures: unknown[] = [];
  const runFromCode: RunInnerTool = async (innerTool, innerInput, options) => {
    const asked = { toolCallId: options.toolCallId, tool: innerTool, input: innerInput };
    const result = await runUnasked(config, ctx, innermost(asked), options.signal).catch(
      (error: unknown) => {
        // What a tool throws is a result, so this was a hook, unless the code has ended.
        if (!options.signal.aborted) failures.push(error);
        throw error;
      },
    );
    if (result.isError) throw errorOf({ ...result, message: describeCause(result.output) });
    return result.output;
  };
  const running = innerCallsOf(tool)?.runWith(runFromCode) ?? tool;
  const result = await running.executeForModel(input, options);
  if (failures.length > 0) throw failures[0];
  return finishedCall(config, ctx, run, result);
}

/** A call that hooks are asked about. */
type HookedCall = Omit<ToolRun, 'tool'> & { readonly tool: Pick<BoundTool, 'schema'> };

/** What a tool returned, as the model gets it. */
export async function finishedCall(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  call: HookedCall,
  result: ToolModelResult<unknown>,
): Promise<CallOutcome> {
  const { tool } = call;
  const { errorName, ...stored } = resultOf(tool.schema, result);
  const outputOf = ({ schema }: { readonly schema: ToolSchema }) =>
    result.ok && schema.name === tool.schema.name ? (result.output as never) : undefined;
  const changed = await config.afterTool?.({ ...hookCall(call), outputOf }, stored, ctx);
  const told = changed ? changedResult(changed) : stored;
  // The text of an error is still one after a hook that only passes it on.
  const isError = errorName !== undefined && told.output === stored.output;
  return isError ? { ...told, errorName } : told;
}

/** Runs a call from code, which cannot wait for a person. */
async function runUnasked(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  asked: ToolRun,
  signal: AbortSignal,
): Promise<CallOutcome> {
  const plan = await planRun(config, ctx, asked);
  if (plan.kind === 'ask') return { output: cannotAsk(plan.approval.toolName), isError: true };
  return plan.kind === 'reply' ? plan.result : runTool(config, ctx, plan.run, signal);
}

const isValid = ({ input: schema }: ToolSchema, input: unknown): boolean =>
  Result.isSuccess(decodeWire(schema, input));

const hookCall = ({ toolCallId, tool, input }: HookedCall): LoopToolCall => ({
  toolCallId,
  toolName: tool.schema.name,
  input,
  inputOf: (one) => inputOf(one, { toolName: tool.schema.name, input }),
});
