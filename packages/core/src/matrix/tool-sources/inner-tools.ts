import { Result } from 'effect';
import { wireCodecOf } from '../json-codec.js';
import {
  type AnyToolDefinition,
  type BoundTool,
  Tool,
  type ToolBindOptions,
  type ToolExecuteOptions,
  type ToolExecutionContext,
} from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import type { ToolSource, ToolSourceContext } from '../tool-source.js';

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

/**
 * Runs one of the inner tools and gives its output as JSON. Rejects with an error whose message a
 * model can act on, and with the reason of the signal when the call is cancelled.
 */
export type CallInnerTool = (
  name: string,
  input: unknown,
  options: ToolExecuteOptions,
) => Promise<unknown>;

const callerOf =
  (tools: ReadonlyMap<string, BoundTool>): CallInnerTool =>
  async (name, input, options) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`There is no tool ${JSON.stringify(name)}`);
    const result = await tool.executeForModel(input, options);
    if (!result.ok) throw new Error(result.error.message);
    // An output may be a Date or a class, and hold a secret as `Redacted`.
    const json = wireCodecOf(tool.schema.output).encode(result.output);
    const output = Result.isSuccess(json) ? json.success : result.output;
    return JSON.parse(JSON.stringify(output) ?? 'null');
  };

const byName = <T extends { readonly name: string }>(all: ReadonlyArray<T>): ReadonlyArray<T> => [
  ...new Map(all.map((item) => [item.name, item])).values(),
];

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
}): AnyToolDefinition {
  const { tools, execute, ...told } = options;
  const definition = Tool.fromJsonSchema({
    ...told,
    // `bind` below hands over the bound tools where other tools find their layers.
    execute: (ctx) => execute((ctx.layers as { call: CallInnerTool }).call, ctx),
  });
  return {
    ...definition,
    dependencyLayers: byName(tools.flatMap((tool) => tool.dependencyLayers)),
    emitEvents: byName(tools.flatMap((tool) => tool.emitEvents)),
    replyEvents: tools.flatMap((tool) => tool.replyEvents ?? []),
    bind: (bindOptions: ToolBindOptions<never>) => {
      const bound = tools.map((tool) => (tool as unknown as typeof definition).bind(bindOptions));
      const call = callerOf(new Map(bound.map((tool) => [tool.schema.name, tool])));
      return definition.bind({ ...bindOptions, layers: { call } as never });
    },
  } as unknown as AnyToolDefinition;
}
