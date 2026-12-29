import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import { ToolFinished, ToolStarted } from '../chat/events.js';
import type { BoundTool } from '../tool.js';
import type { LoopRun } from './loop-run.js';
import type { PendingCall } from './next-step.js';
import type { LoopAgentContext, LoopConfig, LoopToolResult } from './options.js';
import {
  cutOff,
  invalidJson,
  nobodyKnows,
  noSuchTool,
  refused,
  toolHasChanged,
  toolIsGone,
} from './tool-results.js';
import {
  type Approval,
  innermost,
  isAsApproved,
  type Plan,
  planRun,
  runTool,
  type ToolRun,
} from './tool-runs.js';
import { readAnswer } from './typed-answer.js';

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
  const planned = await Promise.all(
    calls.map(async (pending) => {
      const kept = run.keptCall(pending.call.toolCallId);
      if (kept?.state === 'over') {
        return { pending, plan: { kind: 'reply', ...(kept.result as Finished) } as const };
      }
      // The tool of one that waits has not done anything yet, so nobody has to wonder what.
      const hasBegun = pending.hasBegun && !kept;
      return { pending, plan: await planFor(config, ctx, tools, { ...pending, hasBegun }) };
    }),
  );
  run.signal.throwIfAborted();
  await Promise.all(
    planned.map(async ({ pending, plan }) => {
      if (plan.kind === 'ask') return;
      const { toolCallId } = pending.call;
      const say = ({ toolName, result }: Finished): void =>
        run.emit(ToolFinished.make({ toolCallId, toolName, ...result }));
      if (plan.kind === 'reply') return say(plan);
      const toolName = plan.run.tool.schema.name;
      if (!pending.hasBegun) run.emit(ToolStarted.make({ toolCallId, toolName }));
      // Before the tool does anything: whoever finds nothing there may run it.
      const isAwaited = !pending.hasBegun && !mayRunAgain(plan.run.tool, pending);
      await run.keepCall(toolCallId, {
        ready: isAwaited ? run.stored() : undefined,
        work: async () => ({ toolName, result: await runTool(config, ctx, plan.run) }),
        say,
      });
    }),
  );
  return planned.flatMap(({ plan }) => (plan.kind === 'ask' ? [plan.approval] : []));
}

/** What came of a call. The next version of the app may be the one that reads it. */
type Finished = Pick<Extract<Plan, { kind: 'reply' }>, 'toolName' | 'result'>;

/** Whether a call that has begun runs again when nobody knows how far it came. */
const mayRunAgain = ({ rerunAfterCrash }: BoundTool, { approved }: PendingCall): boolean =>
  rerunAfterCrash ?? approved === undefined;

/** What to do about a call that was at work when the process before this one died. */
async function planAgain(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  tools: ReadonlyArray<BoundTool>,
  pending: PendingCall,
): Promise<Plan> {
  const { toolCallId, toolName, input } = pending.call;
  const tool = tools.find(({ schema }) => schema.name === toolName);
  const asked = tool && innermost({ toolCallId, tool, input });
  if (asked && mayRunAgain(asked.tool, pending)) {
    const plan = planApproved(tools, pending, asked) ?? (await planRun(config, ctx, asked));
    if (plan.kind === 'run') return plan;
  }
  return { kind: 'reply', toolName: asked?.tool.schema.name ?? toolName, result: nobodyKnows() };
}

/**
 * What to do about a call that somebody has approved; `undefined` for any other. What was approved is
 * this tool with this input, and nothing else.
 */
function planApproved(
  tools: ReadonlyArray<BoundTool>,
  { call, approved }: PendingCall,
  asked: ToolRun | undefined,
): Plan | undefined {
  if (!approved) return undefined;
  const { toolName, input } = approved;
  const reply = (result: LoopToolResult): Plan => ({
    kind: 'reply',
    toolName: call.toolName,
    result,
  });
  if (asked?.tool.schema.name !== toolName) return reply(toolIsGone(toolName, tools));
  if (!isAsApproved(asked.tool.schema, input)) return reply(toolHasChanged(toolName));
  return { kind: 'run', run: { ...asked, input } };
}

async function planFor(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  tools: ReadonlyArray<BoundTool>,
  pending: PendingCall,
): Promise<Plan> {
  if (pending.hasBegun) return planAgain(config, ctx, tools, pending);
  const { call, isCutOff } = pending;
  const { toolCallId, toolName, input, invalidInput } = call;
  const reply = (result: LoopToolResult): Plan => ({ kind: 'reply', toolName, result });

  if (isCutOff) return reply(cutOff());
  if (config.answerTool && toolName === ANSWER_TOOL_NAME) {
    const answer = await readAnswer(config.answerTool, call);
    const problem =
      'problem' in answer ? answer.problem : 'call it again, alone, once you have all results.';
    return reply('problem' in answer ? { output: problem, isError: true } : refused(problem));
  }
  const tool = tools.find(({ schema }) => schema.name === toolName);
  const asked = tool && innermost({ toolCallId, tool, input });
  const planned = planApproved(tools, pending, asked);
  if (planned) return planned;
  if (!asked) return reply(noSuchTool(toolName, tools));
  if (invalidInput !== undefined) return reply(invalidJson());
  return planRun(config, ctx, asked);
}
