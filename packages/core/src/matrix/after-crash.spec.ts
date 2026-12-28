import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { AfterCrash } from './after-crash.js';
import { Agent } from './agent.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';

const Go = AgentNetworkEvent.of('go', S.Struct({}));

describe('.afterCrash', () => {
  const builder = Agent.of('worker').listensTo([Go]);

  it("is 'rerun' unless the agent says something else", () => {
    expect(
      builder
        .logic(async () => {})
        .produce()
        .getAfterCrash(),
    ).toBe('rerun');
    for (const mode of ['rerun', 'continue', 'fail'] as const) {
      const agent = builder
        .afterCrash(mode)
        .logic(async () => {})
        .produce();
      expect(agent.getAfterCrash()).toBe(mode);
    }
  });

  it.each([undefined, 'retry', 3, {}])('does not take %j', (mode) => {
    expect(() => builder.afterCrash(mode as AfterCrash)).toThrow(
      "AgentBuilder.afterCrash: takes 'rerun', 'continue' or 'fail', got",
    );
  });

  it('keeps what the builder knows', () => {
    builder.afterCrash('fail').logic(async ({ triggerEvent, attempt }) => {
      expectTypeOf(triggerEvent.name).toEqualTypeOf<'go'>();
      expectTypeOf(attempt).toEqualTypeOf<number>();
    });
    expectTypeOf(builder.afterCrash).parameters.toEqualTypeOf<['rerun' | 'continue' | 'fail']>();
  });
});

describe('ctx.attempt', () => {
  it('is 1 for an agent that is called by itself, unless that says something else', async () => {
    const seen: number[] = [];
    const agent = Agent.of('worker')
      .listensTo([Go])
      .logic(async ({ attempt }) => void seen.push(attempt));
    const triggerEvent = { ...Go.make({}), meta: { runId: 'r', contextId: 'c' } };
    await agent.invoke({ triggerEvent });
    await agent.invoke({ triggerEvent, attempt: 3 });
    expect(seen).toEqual([1, 3]);
  });
});
