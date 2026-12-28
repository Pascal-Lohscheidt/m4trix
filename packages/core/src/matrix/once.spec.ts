import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import { createOnce, type OnceControls, type OnceNote } from './once.js';
import { Tool } from './tool.js';

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const { signal } = new AbortController();
const ids = { runId: 'r', agentId: 'payer', eventId: 'go' };

/** The steps of one invocation, with what is stored of them. */
const create = (stored = new Map<string, OnceNote>(), own = ids) => {
  const once = createOnce({
    ...own,
    find: (id) => stored.get(id),
    keep: async (id, note) => {
      const kept = stored.get(id) ?? note;
      stored.set(id, kept);
      return kept;
    },
  });
  return { stored, logic: () => once.within({ signal }), once };
};
const keyOf = async (of = ids, key = 'charge', toolCallId?: string): Promise<string> => {
  const tool = toolCallId === undefined ? undefined : { name: 'pay', toolCallId };
  const fn = createOnce(of).within({ signal, tool });
  return fn(key, ({ idempotencyKey }) => idempotencyKey);
};

describe('once', () => {
  it('runs its function, stores what that returns, and gives it', async () => {
    const { logic, stored } = create();
    const fn = vi.fn((_: OnceControls) => ({ id: 'ch_1' }));
    expect(await logic()('charge', fn)).toEqual({ id: 'ch_1' });
    expect(fn).toHaveBeenCalledWith({ idempotencyKey: expect.any(String), signal });
    const [[id, note] = []] = [...stored];
    expect(id).toBe(fn.mock.calls[0]?.[0].idempotencyKey);
    expect(note).toEqual({ key: 'charge', value: { id: 'ch_1' } });
  });

  it('gives what is stored the next time, and does not run its function', async () => {
    const { stored, logic } = create();
    await logic()('charge', () => 1);
    const fn = vi.fn(() => 2);
    expect(await create(stored).logic()('charge', fn)).toBe(1);
    expect(fn).not.toHaveBeenCalled();
  });

  it('knows a step that gave nothing', async () => {
    const { stored, logic } = create();
    expect(await logic()('mail', () => {})).toBeUndefined();
    const fn = vi.fn();
    expect(await create(stored).logic()('mail', fn)).toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
  });

  it('says who has used a key twice, also when that has no name', async () => {
    const twice = async (own: Omit<typeof ids, 'agentId'> & { readonly agentId?: string }) => {
      const step = createOnce({ agentId: undefined, ...own }).within({ signal });
      await step('charge', () => 1);
      return step('charge', () => 2);
    };
    await expect(twice(ids)).rejects.toThrow('agent "payer" has used this key before');
    const { agentId: _, ...nameless } = ids;
    await expect(twice(nameless)).rejects.toThrow('the agent has used this key before');
  });

  it('gives the result of another process that was faster', async () => {
    const once = createOnce({ ...ids, keep: async () => ({ key: 'charge', value: 'theirs' }) });
    expect(await once.within({ signal })('charge', () => 'mine')).toBe('theirs');
  });

  it('gives a copy: nobody changes what the next one gets', async () => {
    const { logic } = create();
    const mine = { items: [1] };
    const first = await logic()('list', () => mine);
    mine.items.push(2);
    first.items.push(3);
    expect(first).toEqual({ items: [1, 3] });
    expect(await logic()('list', () => mine)).toEqual({ items: [1] });
  });

  it('rejects with what its function throws, and tries again when it is asked to', async () => {
    const { logic, stored } = create();
    const once = logic();
    const keys: string[] = [];
    const error = new Error('card declined');
    await expect(
      once('charge', async ({ idempotencyKey }) => {
        keys.push(idempotencyKey);
        throw error;
      }),
    ).rejects.toBe(error);
    expect(stored.size).toBe(0);
    await once('charge', ({ idempotencyKey }) => void keys.push(idempotencyKey));
    expect(keys[1]).toBe(keys[0]);
  });

  it('does not take the same key twice, side by side or one after the other', async () => {
    const { logic } = create();
    const once = logic();
    const fn = vi.fn(async () => 1);
    const both = await Promise.allSettled([once('charge', fn), once('charge', fn)]);
    expect(both.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    await expect(once('charge', fn)).rejects.toThrow(
      'ctx.once("charge"): agent "payer" has used this key before, for the same event. Give every ' +
        'step a key of its own. In a loop, add what the step is about: once(`charge:$',
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ paidAt: new Date(0) }, 'a Date at paidAt'],
    [new Map(), 'a Map'],
    [[1, undefined], 'undefined at [1]'],
    [{ n: Number.NaN }, 'NaN at n'],
    [{ price: { toJSON: () => '1' } }, 'an object at price'],
  ])('does not take %o, which JSON does not hold as it is', async (value, what) => {
    const { logic, stored } = create();
    await expect(logic()('charge', () => value)).rejects.toThrow(
      `ctx.once("charge"): its result cannot be stored, as there is ${what}. Its function has run.`,
    );
    expect(stored.size).toBe(0);
  });

  it.each([undefined, '', 3])('does not take %j for a key', async (key) => {
    const fn = vi.fn();
    await expect(create().logic()(key as string, fn)).rejects.toThrow(
      'key has to be a text that names the step',
    );
    expect(fn).not.toHaveBeenCalled();
  });

  it('does not take a value in place of a function', async () => {
    await expect(create().logic()('a', 'b' as never)).rejects.toThrow('fn has to be a function');
  });

  it('has a key for services that is the same for one step only', async () => {
    const first = await keyOf();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await keyOf()).toBe(first);
    const others = await Promise.all([
      keyOf({ ...ids, runId: 'other' }),
      keyOf({ ...ids, agentId: 'other' }),
      keyOf({ ...ids, eventId: 'other' }),
      keyOf(ids, 'other'),
      keyOf(ids, 'charge', 'call-1'),
      keyOf(ids, 'charge', 'call-2'),
    ]);
    expect(new Set([first, ...others]).size).toBe(7);
  });

  it('has keys for each call of a tool, and one step for all tries of it', async () => {
    const { once } = create();
    const fn = vi.fn(() => 1);
    const call = (toolCallId: string) => once.within({ signal, tool: { name: 'pay', toolCallId } });
    await call('x')('charge', fn);
    await call('y')('charge', fn);
    expect(fn).toHaveBeenCalledTimes(2);
    // The second try.
    expect(await call('x')('charge', fn)).toBe(1);
    expect(fn).toHaveBeenCalledTimes(2);
    const again = call('x');
    await again('charge', fn);
    await expect(again('charge', fn)).rejects.toThrow('the call of tool "pay" has used this key');
  });

  it('is typed by what its function returns', () => {
    const once = create().logic();
    expectTypeOf(once('a', async () => ({ id: 'x' }))).resolves.toEqualTypeOf<{ id: string }>();
    expectTypeOf(once('b', () => 1)).resolves.toEqualTypeOf<number>();
    once('c', (controls) => {
      expectTypeOf(controls).toEqualTypeOf<{
        readonly idempotencyKey: string;
        readonly signal: AbortSignal;
      }>();
    });
  });
});

describe('ctx.once without a network', () => {
  it('runs its function, for an agent and for its tools', async () => {
    const got: unknown[] = [];
    let tries = 0;
    const pay = Tool.of({ name: 'pay', description: 'Pays' })
      .retry({ times: 1 })
      .define(async ({ once }) => {
        const id = await once('charge', () => `ch_${++tries}`);
        if (got.length === 1) {
          got.push('failed');
          throw new Error('after the charge');
        }
        return id;
      });
    const agent = Agent.of('payer')
      .listensTo([Go])
      .tools([pay])
      .logic(async ({ once, tools }) => {
        got.push(await once('draw', () => 7));
        got.push(await tools.get(pay).execute());
      });
    await agent.invoke();
    // The step had worked: the second try of the tool has its result.
    expect(got).toEqual([7, 'failed', 'ch_1']);
  });

  it('names the same step alike for the same event', async () => {
    const keys: string[] = [];
    const agent = Agent.of('payer')
      .listensTo([Go])
      .logic(async ({ once }) => {
        await once('charge', ({ idempotencyKey }) => void keys.push(idempotencyKey));
      });
    const triggerEvent = { ...Go.make({}), meta: { runId: 'r', contextId: 'c', eventId: 'e' } };
    await agent.invoke({ triggerEvent });
    await agent.invoke({ triggerEvent });
    await agent.invoke();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('is there for a tool that no agent calls', async () => {
    const roll = Tool.of({ name: 'roll', description: 'Rolls a die' }).define(({ once }) =>
      once('roll', () => 4),
    );
    expect(await roll.bind({ layers: {} }).execute({})).toBe(4);
  });
});
