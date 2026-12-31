import { Result } from 'effect';
import { outerRunOf } from '../agent-network/place.js';
import { mergeDependencyLayers } from '../dependency-layer.js';
import { wireCodecOf } from '../json-codec.js';
import type { ModelToolContent } from '../model/chat-model.js';
import { sharedMap } from '../shared-map.js';
import { isTagged } from '../tagged.js';
import {
  type AnyToolDefinition,
  type BoundTool,
  Tool,
  type ToolBindOptions,
  type ToolExecuteOptions,
  type ToolExecutionContext,
} from '../tool.js';
import { asAnswer, errorOf, type ToolApprovalError, ToolDefinitionError } from '../tool-errors.js';
import type { ToolSource, ToolSourceContext } from '../tool-source.js';
import { isRecord } from './json-schema-tool.js';

/**
 * The tools for this run out of a list as in `tools.with`, or of one source. Rejects when two of
 * them share a name.
 */
export async function toolsOf(
  from: ToolSource | ReadonlyArray<AnyToolDefinition | ToolSource>,
  ctx: ToolSourceContext,
): Promise<ReadonlyArray<AnyToolDefinition>> {
  const items: ReadonlyArray<AnyToolDefinition | ToolSource> =
    typeof from === 'function' ? [from] : from;
  const found = await Promise.all(
    items.map(async (item) => (typeof item === 'function' ? item(ctx) : [item])),
  );
  const tools = found.flat();
  const names = new Set<string>();
  for (const { schema } of tools) {
    if (names.has(schema.name)) {
      const reason = `Two tools are named "${schema.name}": the model could not tell them apart`;
      throw new ToolDefinitionError(schema.name, reason);
    }
    names.add(schema.name);
  }
  return tools;
}

const listed = sharedMap<ToolSource, ReadonlyArray<AnyToolDefinition | ToolSource>>(
  'listed-tools/1',
);

/** `source`, which gets its tools out of `from`: `listedTools` finds them if that is a list. */
export function sourceOver(
  from: ToolSource | ReadonlyArray<AnyToolDefinition | ToolSource>,
  source: ToolSource,
): ToolSource {
  if (typeof from !== 'function') listed.set(source, from);
  return source;
}

/**
 * The tools that are known before anybody asks: those in `items`, and in the lists of `toolSearch`
 * and `codeTool` among them. What another source will return, nobody knows.
 */
export const listedTools = (
  items: ReadonlyArray<AnyToolDefinition | ToolSource>,
): ReadonlyArray<AnyToolDefinition> =>
  items.flatMap((item) =>
    typeof item === 'function' ? listedTools(listed.get(item) ?? []) : [item],
  );

/**
 * Runs one of the inner tools and gives its output as JSON; with what the model is shown of it, as a
 * `Tool.result`, when the tool only passes the call on. Rejects with an error whose message a
 * model can act on, and with the reason of the signal when the call is cancelled.
 */
export type CallInnerTool = (
  name: string,
  input: unknown,
  options: InnerCallOptions,
) => Promise<unknown>;

/** The same for a tool that was found by its name, with what a model would be shown of it. */
export type RunInnerTool = (
  tool: BoundTool,
  input: unknown,
  options: InnerCallOptions,
) => Promise<{ readonly output: unknown; readonly content?: ModelToolContent }>;

type InnerCallOptions = ToolExecuteOptions & {
  readonly toolCallId: string;
  readonly signal: AbortSignal;
};

/** Why a call from code did not run. While the code waits, nobody can be asked. */
export const cannotAsk = (toolName: string): string =>
  `Tool "${toolName}" did not run: a person has to approve it, and code cannot ask for that. ` +
  'Call the tool itself, not from code.';

const runInnerTool: RunInnerTool = async (tool, input, options) => {
  const result = await tool.executeForModel(input, options).catch((error: unknown) => {
    const isAsking = isTagged<ToolApprovalError>(error, 'ToolApprovalError');
    throw isAsking ? asAnswer(new Error(cannotAsk(error.toolName))) : error;
  });
  if (!result.ok) throw errorOf(result.error);
  // An output may be a Date or a class, and hold a secret as `Redacted`.
  const json = wireCodecOf(tool.schema.output).encode(result.output);
  return { ...result, output: Result.isSuccess(json) ? json.success : result.output };
};

/** `isPassedOn`: what comes of a call goes to the model as it is, and not to code. */
const callerOf =
  (tools: ReadonlyMap<string, BoundTool>, run: RunInnerTool, isPassedOn: boolean): CallInnerTool =>
  async (name, input, options) => {
    const tool = tools.get(name);
    if (!tool) throw asAnswer(new Error(`There is no tool ${JSON.stringify(name)}`));
    const { output, content } = await run(tool, input, options);
    const json = JSON.parse(JSON.stringify(output) ?? 'null');
    return content && isPassedOn ? Tool.result({ output: json, content }) : json;
  };

/** The call that a call of a tool passes on. */
type PassedOn<TTool> = { readonly tool: TTool; readonly input: unknown };

/** What a loop has to know of a tool that runs others, to have a say in those calls as well. */
export type InnerCalls = {
  /** The call behind this one, when the tool does nothing but pass it on to a tool it has. */
  passedOn(input: unknown): PassedOn<BoundTool> | undefined;
  /** The same tool, with the others run by `run`. */
  runWith(run: RunInnerTool): BoundTool;
};

const innerCalls = sharedMap<BoundTool, InnerCalls>('inner-calls/1');

/** For a bound tool that runs others; `undefined` for any other. */
export const innerCallsOf = (tool: BoundTool): InnerCalls | undefined => innerCalls.get(tool);

const byName = <T extends { readonly name: string }>(all: ReadonlyArray<T>): ReadonlyArray<T> => [
  ...new Map(all.map((item) => [item.name, item])).values(),
];

/** What `bind` hands over where other tools find their layers. */
type Inner = { readonly call: CallInnerTool } & Pick<InnerCalls, 'passedOn'>;

/**
 * A tool that runs others. Those are bound as it is: they get the layers, the signal and the
 * principal of the agent, are traced one by one, and may emit what they declare. So the tool asks
 * an agent for all that they need.
 */
export function toolOverTools(options: {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly tools: ReadonlyArray<AnyToolDefinition>;
  readonly execute: (
    call: CallInnerTool,
    ctx: Pick<
      ToolExecutionContext<Record<string, unknown>, object>,
      'input' | 'signal' | 'toolCallId'
    >,
  ) => Promise<unknown>;
  /** For a tool that only passes a call on: to which one. It needs an approval when that one does. */
  readonly passesOn?: (input: Record<string, unknown>) => PassedOn<string>;
}): AnyToolDefinition {
  const { tools, execute, passesOn, ...told } = options;
  const definition = Tool.fromJsonSchema({
    ...told,
    execute: (ctx) => execute((ctx.layers as Inner).call, ctx),
    // Nobody knows which of the others it had called.
    ...(tools.some((tool) => tool.rerunAfterCrash === false)
      ? { rerunAfterCrash: false }
      : passesOn && { rerunAfterCrash: true }),
    ...(passesOn && {
      needsApproval: async (input, { layers, toolCallId, signal }) => {
        const inner = (layers as Inner).passedOn(input);
        return (await inner?.tool.needsApproval(inner.input, { toolCallId, signal })) ?? false;
      },
    }),
  });
  return {
    ...definition,
    dependencyLayers: mergeDependencyLayers(
      tools.flatMap((tool) => tool.dependencyLayers),
      `The tools behind "${told.name}"`,
    ),
    emitEvents: byName(tools.flatMap((tool) => tool.emitEvents)),
    replyEvents: tools.flatMap((tool) => tool.replyEvents ?? []),
    agents: [...new Set(tools.flatMap((tool) => tool.agents ?? []))],
    bind: (bindOptions: ToolBindOptions<never>) => {
      const all = tools.map((tool) => (tool as unknown as typeof definition).bind(bindOptions));
      const bound = new Map(all.map((tool) => [tool.schema.name, tool as BoundTool]));
      const passedOn = (given: unknown): PassedOn<BoundTool> | undefined => {
        const inner = isRecord(given) ? passesOn?.(given) : undefined;
        const tool = inner && bound.get(inner.tool);
        return tool && { tool, input: inner.input };
      };
      const runWith = (run: RunInnerTool): BoundTool => {
        const inner: Inner = { call: callerOf(bound, run, passesOn !== undefined), passedOn };
        // What the others do counts, not that this one waits for them.
        const runOfItsOwn = bindOptions.run && outerRunOf(bindOptions.run);
        return definition.bind({ ...bindOptions, run: runOfItsOwn, layers: inner as never });
      };
      const tool = runWith(runInnerTool);
      innerCalls.set(tool, { passedOn, runWith });
      return tool;
    },
  } as unknown as AnyToolDefinition;
}
