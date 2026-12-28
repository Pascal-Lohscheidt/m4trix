import { beforeEach, describe, expect, it } from 'vitest';
import { withChildren } from './children-elsewhere.js';
import type { LogPosition } from './conversation-reads.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import { createRunRegistry, type RunningRun, type RunRegistry } from './run-registry.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const { childStarted, childEnded, completed } = RunLifecycleEvent;
const conversation = { contextId: 'chat' };
const run = { runId: 'r', contextId: 'chat' };

let store: ReturnType<typeof createInMemoryNetworkStore>;
let registry: RunRegistry;
beforeEach(() => {
  store = createInMemoryNetworkStore();
  registry = createRunRegistry();
});

const add = (eventId: string, of: typeof run, name = 'said', payload: unknown = {}) =>
  store.append(
    { namespace: 'anonymous', contextId: of.contextId },
    { name, payload, meta: { ...of, eventId } },
  );
const at = (eventId: string, runId = 'r'): LogPosition => ({
  after: { contextId: 'chat', runId, eventId },
  next: [],
  cursor: 'c',
});
const find = (position: LogPosition, isNow = false) =>
  withChildren({ store, registry, conversation }, Promise.resolve(position), isNow);

describe('the child runs at a position in a run of another process', () => {
  const child = (runId: string, contextId = runId) => ({ runId, contextId });

  it('are those that began before it, and are not over there', async () => {
    await add('e1', run, childStarted, child('over'));
    await add('e2', run, childStarted, child('open'));
    await add('e3', run, childEnded, child('over'));
    await add('e4', run, childStarted, { ...child('detached'), detached: true });
    await add('e5', run, childStarted, child('later'));
    const found = await find(at('e4'));
    expect(found).toEqual({
      ...at('e4'),
      children: [
        { run: child('open'), parentRunId: 'r', isDetached: false, last: undefined },
        { run: child('detached'), parentRunId: 'r', isDetached: true, last: undefined },
      ],
    });
  });

  it('are now those that go on, with the runs begun in them, each from its newest event on', async () => {
    await add('e1', run, childStarted, child('ended'));
    await add('e2', run, childStarted, child('open'));
    await add('x1', child('ended'), completed);
    await add('o1', child('open'));
    await add('o2', child('open'), childStarted, child('deep'));
    // The end of a run in it is not its own, also when both have one conversation.
    await add('o3', child('other', 'open'), completed);
    await add('d1', child('deep'), childStarted, child('new'));
    const { children } = await find(at('e2'), true);
    expect(children).toEqual([
      { run: child('open'), parentRunId: 'r', isDetached: false, last: 'o2' },
      { run: child('deep'), parentRunId: 'open', isDetached: false, last: 'd1' },
      { run: child('new'), parentRunId: 'deep', isDetached: false, last: undefined },
    ]);
  });

  it('are not looked for when the run is here, or nothing is before the position', async () => {
    await add('e1', run, childStarted, child('open'));
    const beginning: LogPosition = { after: undefined, next: [], cursor: undefined };
    expect(await find(beginning)).toBe(beginning);
    registry.add({ meta: run, principalId: undefined } as RunningRun);
    const position = at('e1');
    expect(await find(position)).toBe(position);
  });
});
