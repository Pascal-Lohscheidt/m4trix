import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import { ToolFinished, ToolStarted } from '../chat/events.js';
import type { BoundTool } from '../tool.js';
import type { LoopRun } from './loop-run.js';
import type { PendingCall } from './next-step.js';
import type { LoopAgentContext, LoopConfig, LoopToolResult } from './options.js';
import { cutOff, invalidJson, noSuchTool, refused } from './tool-results.js';
import { type Approval, innermost, type Plan, planRun, runTool } from './tool-runs.js';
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
    calls.map(async (pending) => ({
      toolCallId: pending.call.toolCallId,
      plan: await planFor(config, ctx, tools, pending),
    })),
  );
  run.signal.throwIfAborted();
  await Promise.all(
    planned.map(async ({ toolCallId, plan }) => {
      if (plan.kind === 'ask') return;
      const toolName = plan.kind === 'run' ? plan.run.tool.schema.name : plan.toolName;
      if (plan.kind === 'run') run.emit(ToolStarted.make({ toolCallId, toolName }));
      const result = plan.kind === 'run' ? await runTool(config, ctx, plan.run) : plan.result;
      run.emit(ToolFinished.make({ toolCallId, toolName, ...result }));
    }),
  );
  return planned.flatMap(({ plan }) => (plan.kind === 'ask' ? [plan.approval] : []));
}

async function planFor(
  config: LoopConfig,
  ctx: LoopAgentContext<never>,
  tools: ReadonlyArray<BoundTool>,
  { call, approved, isCutOff }: PendingCall,
): Promise<Plan> {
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
  if (!tool) return reply(noSuchTool(toolName, tools));
  if (invalidInput !== undefined) return reply(invalidJson());

  const asked = innermost({ toolCallId, tool, input });
  // What was approved is this tool with this input, and nothing else.
  if (approved && approved.toolName === asked.tool.schema.name) {
    return { kind: 'run', run: { ...asked, input: approved.input } };
  }
  return planRun(config, ctx, asked);
}
