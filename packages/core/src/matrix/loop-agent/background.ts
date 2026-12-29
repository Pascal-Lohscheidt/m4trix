import { isChildContext } from '../agent-network/child-context.js';
import type { ChildEndedPayload } from '../agent-network/run-lifecycle.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import { sharedMap } from '../shared-map.js';
import type { AnyToolDefinition, BoundTool, ToolBindOptions, ToolSchema } from '../tool.js';
import type { ToolModelResult } from '../tool-errors.js';
import { listedTools } from '../tool-sources/inner-tools.js';
import type { LoopAgentTools } from './options.js';

/**
 * Tools that can work in the background. A call of one begins a task, which is a detached run, and
 * the turn goes on. The runtime tells the agent that began it when it is over (see
 * `task-reports.ts`), so only one that listens to that has its tools work like this.
 */

/** What an agent has to know of such a tool to tell what came of a task. */
export type BackgroundTool = {
  readonly schema: ToolSchema;
  /** The name of the event that begins a task. */
  readonly begunWith: string;
  /**
   * What came of a task that is over. The same however often it is asked, and in whichever process:
   * `events` reads what the store has of its run. Rejects when that is needed and fails.
   */
  readonly resultOf: (
    ended: ChildEndedPayload,
    events: () => Promise<ReadonlyArray<Pick<StoredEvent, 'name' | 'payload'>>>,
  ) => Promise<FinishedTask>;
  /** The task was told of, so nobody will ask about it again. */
  readonly forget: (ended: ChildEndedPayload) => void;
};

export type FinishedTask = {
  /** What the tool was called with. */
  readonly input: unknown;
  /** What it returned, as if somebody had waited for it. */
  readonly result: ToolModelResult<unknown>;
};

/** By the name of the event that begins their tasks. */
export type BackgroundTools = ReadonlyMap<string, BackgroundTool>;

const known = sharedMap<AnyToolDefinition, BackgroundTool>('background-tools/1');
const beginners = sharedMap<BoundTool, { readonly of: BackgroundTool; readonly begin: BoundTool }>(
  'beginners/1',
);

/**
 * `tool`, which waits for the end of a task, as one that can also work in the background: `begin`
 * is the tool that only begins a task, and returns what the model is told then.
 */
export function inBackground(
  tool: AnyToolDefinition,
  begin: AnyToolDefinition,
  about: Omit<BackgroundTool, 'schema'>,
): AnyToolDefinition {
  const background = { ...about, schema: tool.schema };
  const either = {
    ...tool,
    bind: (options: ToolBindOptions<never, never>) => {
      const bound = tool.bind(options as never) as BoundTool;
      beginners.set(bound, { of: background, begin: begin.bind(options as never) as BoundTool });
      return bound;
    },
  } as unknown as AnyToolDefinition;
  known.set(either, background);
  return either;
}

/** Those among `tools`, also behind `toolSearch` and `codeTool`. */
export const backgroundToolsOf = (tools: LoopAgentTools): BackgroundTools =>
  new Map(
    listedTools(tools).flatMap((tool) => {
      const background = known.get(tool);
      return background ? [[background.begunWith, background]] : [];
    }),
  );

/**
 * The tool that begins a task instead of `tool`. None when it does not work in the background, and
 * where nobody would hear of the end: in a conversation of its own that an agent has begun, the
 * answer goes to that one, and what is said after it to nobody.
 */
export function beginnerOf(
  tool: BoundTool,
  tools: BackgroundTools,
  contextId: string,
): BoundTool | undefined {
  const found = beginners.get(tool);
  const isHeardOf = found && tools.get(found.of.begunWith) === found.of;
  return isHeardOf && !isChildContext(contextId) ? found.begin : undefined;
}
