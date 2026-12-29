import { describe, expect, it, vi } from 'vitest';
import { handedOver } from './handover.js';
import { NetworkStoppedError } from './run-errors.js';

describe('handedOver', () => {
  it('sends whoever follows the run here to the other process, and still takes a stop', async () => {
    const elsewhere = {
      meta: { runId: 'r', contextId: 'c' },
      takenId: undefined,
      outcome: async () => ({ status: 'completed', payload: { reason: 'settled' } }) as const,
      follow: vi.fn(),
      onOver: vi.fn(),
      cancel: async () => true,
      publish: async () => true,
      reply: async () => true,
    };
    const run = handedOver(elsewhere);
    expect(run).toMatchObject({ meta: { runId: 'r', contextId: 'c' }, takenId: undefined });
    await expect(run.outcome()).rejects.toEqual(new NetworkStoppedError('r'));
    expect(await run.cancel('requested')).toBe(true);
    // There is nothing to see of it here any more.
    const onEnd = vi.fn();
    const following = run.follow({ children: true, seen: new Set(), onEnd });
    following.resume();
    following.pause();
    await following.finish();
    following.stop();
    expect(onEnd).not.toHaveBeenCalled();
    expect(elsewhere.follow).not.toHaveBeenCalled();
  });
});
