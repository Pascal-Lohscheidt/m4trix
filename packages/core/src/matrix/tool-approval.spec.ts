import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { DependencyLayer } from './dependency-layer.js';
import type { Principal } from './principal.js';
import { Tool } from './tool.js';
import { ToolApprovalError, ToolInputError, toToolModelError } from './tool-errors.js';

const Limits = DependencyLayer.of({ name: 'Limits', config: S.Struct({}) }).define<{
  free: number;
}>();
const Input = S.Struct({ amount: S.NumberFromString });

const setup = (ask: (tool: typeof refund) => typeof refund) => {
  const run = vi.fn();
  const bound = ask(refund)
    .define(({ input }) => {
      run(input.amount);
      return 'refunded';
    })
    .bind({ layers: { Limits: { free: 50, config: {} } }, principal: { id: 'ann' } });
  return { run, bound };
};
const refund = Tool.of({ name: 'refund', description: 'Pays money back' })
  .input(Input)
  .output(S.String)
  .dependsOn(Limits);

describe('a tool with needsApproval()', () => {
  test('does not run before the caller says the call is approved', async () => {
    const { run, bound } = setup((tool) => tool.needsApproval());

    const refused = await bound.execute({ amount: '5' }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ToolApprovalError);
    expect(refused).toMatchObject({
      _tag: 'ToolApprovalError',
      name: 'ToolApprovalError',
      toolName: 'refund',
    });
    // No result for the model: it could only try again.
    await expect(bound.executeForModel({ amount: '5' })).rejects.toBeInstanceOf(ToolApprovalError);
    await expect(bound.execute({ amount: '5' }, { approved: false })).rejects.toThrow(
      'Tool "refund" needs an approval',
    );
    expect(toToolModelError(refused)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();

    expect(await bound.execute({ amount: '5' }, { approved: true })).toBe('refunded');
    expect(await bound.executeForModel({ amount: '6' }, { approved: true })).toEqual({
      ok: true,
      output: 'refunded',
    });
    expect(run.mock.calls).toEqual([[5], [6]]);
  });

  test('says so before the call', async () => {
    const { bound } = setup((tool) => tool.needsApproval());

    expect(await bound.needsApproval({ amount: '5' })).toBe(true);
    expect(await setup((tool) => tool).bound.needsApproval({ amount: '5' })).toBe(false);
  });

  test('can go by the input and by who asks', async () => {
    const { run, bound } = setup((tool) =>
      tool.needsApproval(async (input, ctx) => {
        expectTypeOf(input).toEqualTypeOf<{ readonly amount: number }>();
        expectTypeOf(ctx.layers.Limits.free).toEqualTypeOf<number>();
        expectTypeOf(ctx.principal).toEqualTypeOf<Principal | undefined>();
        expect(ctx).toMatchObject({ principal: { id: 'ann' }, toolCallId: 'call-1' });
        return input.amount > ctx.layers.Limits.free;
      }),
    );
    const call = { toolCallId: 'call-1' };

    expect(await bound.needsApproval({ amount: '51' }, call)).toBe(true);
    expect(await bound.needsApproval({ amount: '50' }, call)).toBe(false);
    await expect(bound.execute({ amount: '51' }, call)).rejects.toBeInstanceOf(ToolApprovalError);
    expect(await bound.execute({ amount: '50' }, call)).toBe('refunded');
    expect(run.mock.calls).toEqual([[50]]);
  });

  test.each([
    [
      'throws',
      () => {
        throw new Error('no idea');
      },
    ],
    ['rejects', () => Promise.reject(new Error('no idea'))],
    ['says nothing', () => undefined as unknown as boolean],
  ])('needs one when its function %s', async (_, rule) => {
    const { run, bound } = setup((tool) => tool.needsApproval(rule));

    expect(await bound.needsApproval({ amount: '1' })).toBe(true);
    await expect(bound.execute({ amount: '1' })).rejects.toBeInstanceOf(ToolApprovalError);
    expect(run).not.toHaveBeenCalled();
  });

  test('asks for none when the input is invalid: such a call does not run', async () => {
    const rule = vi.fn(() => true);
    const { bound } = setup((tool) => tool.needsApproval(rule));

    expect(await bound.needsApproval({ amount: true })).toBe(false);
    await expect(bound.execute({ amount: true })).rejects.toBeInstanceOf(ToolInputError);
    expect(await bound.executeForModel({}, { approved: true })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_input' },
    });
    expect(rule).not.toHaveBeenCalled();
  });

  test('does not run when the run ends while its function decides', async () => {
    const run = new AbortController();
    const { run: ran, bound } = setup((tool) =>
      tool.needsApproval(({ amount }) => {
        run.abort(new Error('stopped'));
        return amount > 50;
      }),
    );

    await expect(bound.execute({ amount: '1' }, { signal: run.signal })).rejects.toThrow('stopped');
    await expect(bound.execute({ amount: '51' }, { signal: run.signal })).rejects.toThrow(
      'stopped',
    );
    expect(ran).not.toHaveBeenCalled();
  });

  test('keeps the types and the rest of the definition', () => {
    const tool = refund.timeout('1 second').needsApproval();
    expectTypeOf(tool).toEqualTypeOf<typeof refund>();

    const defined = tool.retry({ times: 1 }).define(({ input }) => String(input.amount));
    expect(defined.schema.name).toBe('refund');
  });
});
