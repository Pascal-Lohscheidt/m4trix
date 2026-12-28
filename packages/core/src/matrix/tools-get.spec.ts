import { Redacted, Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from './agent.js';
import { DependencyLayer } from './dependency-layer.js';
import { AgentToolCollection, type CallableTool, Tool, type ToolExecuteOptions } from './tool.js';
import { ToolApprovalError, ToolDefinitionError, ToolInputError } from './tool-errors.js';
import { noopRunTraceScope } from './tracing/network-tracer.js';

const Docs = DependencyLayer.of({ name: 'Docs' }).define<{ find(query: string): string[] }>();
const Hit = S.Struct({ title: S.String });

const searchDocs = Tool.of({ name: 'search_docs', description: 'Searches the docs' })
  .input(S.Struct({ query: S.String, limit: S.optional(S.Number) }))
  .output(S.Array(Hit))
  .dependsOn(Docs)
  .define(({ input, layers }) =>
    layers.Docs.find(input.query)
      .slice(0, input.limit)
      .map((title) => ({ title })),
  );
const clock = Tool.of({ name: 'clock', description: 'The time' }).define(({ principal }) => ({
  now: 12,
  for: principal?.id,
}));

describe('tools.get(definition)', () => {
  const layers = { Docs: Docs.make({ find: (query) => [`${query} 1`, `${query} 2`] }) };

  test('calls one known tool from the logic of an agent, typed by its definition', async () => {
    const agent = Agent.of('guide')
      .tools(searchDocs, clock)
      .logic(async ({ tools }) => {
        const hits = await tools.get(searchDocs).execute({ query: 'folds', limit: 1 });
        const time = await tools.get(clock).execute();

        expectTypeOf(hits).toEqualTypeOf<ReadonlyArray<typeof Hit.Type>>();
        expectTypeOf(time).toEqualTypeOf<{ now: number; for: string | undefined }>();
        expectTypeOf(tools.get(searchDocs).execute).parameters.toEqualTypeOf<
          [
            input: { readonly query: string; readonly limit?: number | undefined },
            options?: ToolExecuteOptions,
          ]
        >();
        expect(hits).toEqual([{ title: 'folds 1' }]);
        expect(time).toEqual({ now: 12, for: 'ann' });
      })
      .produce();

    await agent.invoke({ layers, principal: { id: 'ann' } });
    expect.assertions(2);
  });

  test('what does not fit the definition does not compile, and fails', async () => {
    const collection = new AgentToolCollection<typeof searchDocs | typeof clock, typeof Docs>(
      [searchDocs, clock],
      layers,
      () => {},
    );
    const search = collection.get(searchDocs);

    // @ts-expect-error a wrong type
    await expect(search.execute({ query: 1 })).rejects.toBeInstanceOf(ToolInputError);
    // @ts-expect-error a wrong field
    await expect(search.execute({ text: 'x' })).rejects.toBeInstanceOf(ToolInputError);
    // @ts-expect-error the input is missing
    await expect(search.execute()).rejects.toBeInstanceOf(ToolInputError);
  });

  test('works like all other tools: signal, trace, and approvals', async () => {
    const started = vi.fn();
    const signals: AbortSignal[] = [];
    const refund = Tool.of({ name: 'refund', description: 'Pays back' })
      .input(S.Struct({ amount: S.Number }))
      .needsApproval(({ amount }) => amount > 100)
      .define(({ input, signal }) => {
        signals.push(signal);
        return `paid ${input.amount}`;
      });
    const { signal } = new AbortController();
    const agent = Agent.of('payer')
      .tools(refund)
      .logic(async ({ tools }) => {
        const tool = tools.get(refund);

        expect(await tool.execute({ amount: 5 })).toBe('paid 5');
        expect(await tool.needsApproval({ amount: 5 })).toBe(false);
        expect(await tool.needsApproval({ amount: 500 })).toBe(true);
        await expect(tool.execute({ amount: 500 })).rejects.toBeInstanceOf(ToolApprovalError);
        expect(await tool.execute({ amount: 500 }, { approved: true, toolCallId: 'c' })).toBe(
          'paid 500',
        );
      })
      .produce();

    await agent.invoke({
      signal,
      tracing: {
        ...noopRunTraceScope(),
        startRun: (...args) => {
          started(...args);
          return { runId: 'span', end: async () => {} };
        },
      },
    });

    expect(signals).toEqual([signal, signal]);
    expect(started.mock.calls).toEqual([
      ['tool', 'refund', { amount: 5 }],
      ['tool', 'refund', { amount: 500 }],
      ['tool', 'refund', { amount: 500 }],
    ]);
  });

  test('takes values of the type of the input, not their JSON', async () => {
    const received = vi.fn();
    const upload = Tool.of({ name: 'upload', description: 'Uploads' })
      .input(S.Struct({ at: S.Date, text: S.StringFromBase64 }))
      .needsApproval((input) => {
        received(input);
        return false;
      })
      .define(({ input }) => received(input));
    const collection = new AgentToolCollection([upload], {}, () => {});
    // Also valid base64: read as JSON it would be another text.
    const input = { at: new Date(0), text: 'aGk=' };

    await collection.get(upload).execute(input);
    await collection.get(upload).needsApproval(input);
    expect(received.mock.calls).toEqual([[input], [input], [input]]);
  });

  test('a secret in the input gets to the tool, and not into the trace', async () => {
    const traced = vi.fn();
    const login = Tool.of({ name: 'login', description: 'Logs in' })
      .input(S.Struct({ key: S.Redacted(S.String) }))
      .define(({ input }) => Redacted.value(input.key).length);
    const collection = new AgentToolCollection([login], {}, () => {}, undefined, {
      tracing: {
        ...noopRunTraceScope(),
        startRun: (_type, _name, input) => {
          traced(JSON.stringify(input));
          return { runId: 'span', end: async () => {} };
        },
      },
    });

    expect(await collection.get(login).execute({ key: Redacted.make('secret') })).toBe(6);
    expect(traced).toHaveBeenCalledExactlyOnceWith(expect.not.stringContaining('secret'));
  });

  test('throws for a tool the agent does not have, and names those it has', () => {
    const collection = new AgentToolCollection([searchDocs, clock], layers as never, () => {});
    const other = Tool.of({ name: 'other', description: 'Not of this agent' })
      .input(S.Struct({ id: S.String }))
      .define(() => 1);
    const none = new AgentToolCollection([], {}, () => {});

    // @ts-expect-error not a tool of the agent
    const getOther = () => collection.get(other);
    expect(getOther).toThrow(ToolDefinitionError);
    expect(getOther).toThrow(
      'The agent has no tool "other": give it to the agent with .tools(). It has: search_docs, clock',
    );
    // @ts-expect-error the agent has no tools at all
    expect(() => none.get(clock)).toThrow(/no tool "clock".*It has none/);
  });

  test('goes by the definition: another tool of the same name is not the same', () => {
    const second = Tool.of({ name: 'clock', description: 'Another clock' }).define(() => ({
      now: 1,
      for: undefined as string | undefined,
    }));
    const collection = new AgentToolCollection([clock], {}, () => {});

    expect(() => collection.get(second)).toThrow(
      'The agent has another tool named "clock": pass the definition that .tools() got',
    );
  });

  test('finds the tools added with .with() as well', async () => {
    const extra = Tool.of({ name: 'extra', description: 'Added later' })
      .input(S.Struct({ n: S.Number }))
      .define(({ input }) => input.n + 1);
    const all = await new AgentToolCollection([clock], {}, () => {}).with([extra]);

    const result = await all.get(extra).execute({ n: 1 });
    expectTypeOf(result).toEqualTypeOf<number>();
    expect(result).toBe(2);

    const weather = Tool.fromJsonSchema({
      name: 'weather',
      description: 'Weather of a city',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      execute: ({ input }) => ({ asked: input }),
    });
    const tool = (await all.with([weather])).get(weather);
    expect(await tool.execute({ city: 'Oslo', unit: 'C' })).toEqual({
      asked: { city: 'Oslo', unit: 'C' },
    });
    await expect(tool.execute()).rejects.toBeInstanceOf(ToolInputError);
  });

  test('its type can be written down', () => {
    const run = async (tool: CallableTool<{ readonly n: number }, number>) =>
      tool.execute({ n: 1 });
    expectTypeOf(run).returns.resolves.toEqualTypeOf<number>();
  });
});
