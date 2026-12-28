// @vitest-environment node
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { S } from '../agent-network/agent-network-event.js';
import {
  AgentToolCollection,
  type AnyToolDefinition,
  Tool,
  type ToolRunControls,
} from '../tool.js';
import type { ToolSource } from '../tool-source.js';
import { type CodeSandbox, codeTool } from './code-tool.js';

/**
 * Runs the code right here. This is **no** sandbox: the code can do whatever this process can. It
 * is good enough for the code in this file.
 */
const here: CodeSandbox = (code, { call }) => {
  const tools = new Proxy({}, { get: (_, name) => (input: unknown) => call(String(name), input) });
  const AsyncFunction = (async () => {}).constructor as new (
    ...args: string[]
  ) => (tools: object) => Promise<unknown>;
  return new AsyncFunction('tools', code)(tools);
};

const getPrice = Tool.of({ name: 'get_price', description: 'Price of an item' })
  .input(S.Struct({ item: S.String }))
  .output(S.Struct({ cents: S.Int }))
  .define(({ input }) => {
    if (input.item === 'ghost') throw new Error('No such item');
    return { cents: input.item.length * 100 };
  });

/** `run_code` as an agent has it. */
const inAgent = async (
  options: { tools?: ReadonlyArray<AnyToolDefinition>; run?: CodeSandbox } = {},
  controls: ToolRunControls = {},
) => {
  const source = codeTool({ tools: options.tools ?? [getPrice], run: options.run ?? here });
  const all = await new AgentToolCollection([], {}, () => {}, undefined, controls).with([source]);
  const [tool] = all.toTools();
  if (!tool) throw new Error('no tool');
  return {
    description: tool.toJsonSchema().description,
    runCode: (code: string) => tool.executeForModel({ code }, { toolCallId: 'call-1' }),
  };
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('run_code', () => {
  test('runs code that calls the tools as functions', async () => {
    const spans: unknown[] = [];
    const tracing = {
      startRun: (_type: string, name: string, input: unknown) => {
        spans.push([name, input]);
        return { end: () => {} };
      },
    } as never;
    const { runCode } = await inAgent({}, { tracing });
    const code = `
      const prices = await Promise.all(['tea', 'milk'].map((item) => tools.get_price({ item })));
      return { total: prices.reduce((sum, { cents }) => sum + cents, 0) };`;

    expect(await runCode(code)).toEqual({ ok: true, output: { total: 700 } });
    expect(spans).toEqual([
      ['run_code', { code }],
      ['get_price', { item: 'tea' }],
      ['get_price', { item: 'milk' }],
    ]);
  });

  test('tells the model how to call them', async () => {
    const { description } = await inAgent();

    expect(description).toMatch(/body of an async function/);
    expect(
      description.endsWith(`declare const tools: {
  /** Price of an item */
  get_price(input: { item: string }): Promise<{ cents: number }>;
};`),
    ).toBe(true);
  });

  test('gives a call an id that belongs to its own', async () => {
    const ids: string[] = [];
    const note = Tool.of({ name: 'note', description: 'Notes' })
      .input(S.Struct({}))
      .output(S.Null)
      .define(({ toolCallId }) => {
        ids.push(toolCallId);
        return null;
      });
    const { runCode } = await inAgent({ tools: [note] });

    await runCode('await tools.note(); await tools.note({});');

    expect(ids).toEqual(['call-1_1', 'call-1_2']);
  });

  test('throws in the code when a call fails, so that it can go on', async () => {
    const { runCode } = await inAgent();
    const messageOf = (call: string) =>
      runCode(`try { ${call} } catch (error) { return error.message }`);

    expect(await messageOf(`await tools.get_price({ item: 7 })`)).toMatchObject({
      output: expect.stringMatching(/^Invalid input for tool "get_price":\n- item: /),
    });
    expect(await messageOf(`await tools.get_price({ item: 'ghost' })`)).toMatchObject({
      output: 'Tool "get_price" failed: No such item',
    });
    expect(await messageOf(`await tools.toString()`)).toMatchObject({
      output: 'There is no tool "toString"',
    });
    expect(
      await messageOf(`const loop = {}; loop.loop = loop; await tools.get_price(loop)`),
    ).toMatchObject({ output: expect.stringMatching(/circular/i) });
  });

  test('says which tool failed when the code lets the error through', async () => {
    const { runCode } = await inAgent();

    expect(await runCode(`return tools.get_price({ item: 'ghost' })`)).toMatchObject({
      ok: false,
      error: { kind: 'execution_error', message: 'Tool "get_price" failed: No such item' },
    });
  });

  test('does not run what a person has to approve, and says so', async () => {
    const refunded: number[] = [];
    const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
      .input(S.Struct({ amount: S.Number }))
      .output(S.String)
      .needsApproval(({ amount }) => amount > 100)
      .define(({ input }) => {
        refunded.push(input.amount);
        return 'done';
      });
    const { runCode } = await inAgent({ tools: [refund] });

    expect(await runCode('return tools.refund({ amount: 5 })')).toMatchObject({ output: 'done' });
    expect(await runCode('return tools.refund({ amount: 500 })')).toMatchObject({
      ok: false,
      error: {
        message:
          'Tool "refund" did not run: a person has to approve it, and ' +
          'code cannot ask for that. Call the tool itself, not from code.',
      },
    });
    expect(refunded).toEqual([5]);
  });

  test('tells the model what is wrong with its code, or with the sandbox', async () => {
    const { runCode } = await inAgent();
    const down = await inAgent({
      run: () => {
        throw new Error('no sandbox left');
      },
    });

    expect(await runCode('return nothing_there')).toMatchObject({
      ok: false,
      error: {
        kind: 'execution_error',
        message: 'nothing_there is not defined',
      },
    });
    expect(await down.runCode('')).toMatchObject({
      error: { message: 'no sandbox left' },
    });
    const long = await runCode(`throw new Error('x'.repeat(200_000))`);
    expect(!long.ok && long.error.message.length).toBeLessThan(101_000);
  });

  test('gives the result as JSON, cut when it is huge', async () => {
    const { runCode } = await inAgent();

    expect(await runCode('')).toEqual({ ok: true, output: null });
    expect(await runCode('return { at: new Date(0), none: undefined }')).toEqual({
      ok: true,
      output: { at: '1970-01-01T00:00:00.000Z' },
    });
    expect(await runCode('return 10n')).toMatchObject({
      error: { message: expect.stringMatching(/result of the code is not JSON.*BigInt/) },
    });
    expect(await runCode(`return 'x'.repeat(100_001)`)).toEqual({
      ok: true,
      output: `${'x'.repeat(100_000)}\n[cut here: 1 more characters]`,
    });
  });

  test('ends with the run, also when the sandbox does not, and cancels its calls', async () => {
    const run = new AbortController();
    const reason = new Error('run ended');
    const signals: AbortSignal[] = [];
    const wait = Tool.of({ name: 'wait', description: 'Waits' })
      .input(S.Struct({}))
      .output(S.Null)
      .define(({ signal }) => {
        signals.push(signal);
        return new Promise(() => {});
      });
    let callLater: Parameters<CodeSandbox>[1]['call'] | undefined;
    const { runCode } = await inAgent(
      {
        tools: [wait],
        run: (_, { call, signal }) => {
          signals.push(signal);
          callLater = call;
          void call('wait', {});
          return new Promise(() => {});
        },
      },
      { signal: run.signal },
    );

    const waiting = runCode('');
    await settled();
    run.abort(reason);

    await expect(waiting).rejects.toBe(reason);
    expect(signals.map((signal) => signal.reason)).toEqual([reason, reason]);
    await expect(callLater?.('wait', {})).rejects.toBe(reason);
    expect(signals).toHaveLength(2);
  });

  test('ends the calls that the code did not wait for', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    let seen: AbortSignal | undefined;
    const slow = Tool.of({ name: 'slow', description: 'Takes a while' })
      .input(S.Struct({}))
      .output(S.Null)
      .define(async ({ signal }) => {
        seen = signal;
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
        throw new Error('stopped');
      });
    let callLater: Parameters<CodeSandbox>[1]['call'] | undefined;
    const { runCode } = await inAgent({
      tools: [slow],
      run: (code, options) => {
        callLater = options.call;
        return here(code, options);
      },
    });

    expect(await runCode('tools.slow({}); return 1')).toEqual({ ok: true, output: 1 });
    await settled();

    expect(seen?.reason).toEqual(new Error('The code has ended'));
    await expect(callLater?.('slow', {})).rejects.toThrow('The code has ended');
    expect(onUnhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', onUnhandled);
  });
});

describe('codeTool', () => {
  test('takes sources too, and adds nothing without tools', async () => {
    const tools: ToolSource = async () => [getPrice];
    const collection = new AgentToolCollection([], {}, () => {});

    const some = await collection.with([codeTool({ tools, run: here })]);
    const none = await collection.with([codeTool({ tools: [], run: here })]);

    expect(some.toJsonSchemas().map(({ name }) => name)).toEqual(['run_code']);
    expect(none.toJsonSchemas()).toEqual([]);
    expectTypeOf(codeTool({ tools, run: here })).toEqualTypeOf<ToolSource>();
  });
});
