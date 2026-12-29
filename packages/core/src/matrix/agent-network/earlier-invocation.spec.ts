import { describe, expect, it, vi } from 'vitest';
import {
  createDifferenceLog,
  createEarlierInvocation,
  type EarlierChild,
  type EarlierInvocation,
  isAsk,
  type RunKind,
} from './earlier-invocation.js';
import type { Step } from './earlier-steps.js';
import { type ChildStartedEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';

const ids = { runId: 'r', contextId: 'c' };
let count = 0;
/** What `writer` did while it handled the event `go`. */
const did = (name: string, meta: object = {}): StoredEvent => ({
  name,
  meta: { ...ids, eventId: `e${++count}`, agentId: 'writer', causationId: 'go', ...meta },
  payload: {},
});
const asked = (name: string, id: string, meta: object = {}): StoredEvent =>
  did(name, { eventId: id, correlationId: id, ...meta });
const child = (
  runId: string,
  { meta = {}, payload = {}, ...more }: { meta?: object; payload?: object } & Partial<EarlierChild>,
): EarlierChild => ({
  started: {
    name: RunLifecycleEvent.childStarted,
    meta: { ...ids, causationId: 'go', ...meta },
    payload: { runId, contextId: runId, event: 'dig', agentId: 'writer', ...payload },
  } as ChildStartedEnvelope,
  start: { eventId: `start of ${runId}`, payload: {} },
  isAwaited: false,
  ...more,
});
const earlier = (
  log: readonly StoredEvent[],
  { children = [] as readonly EarlierChild[], afterCrash = 'rerun' as const } = {},
) =>
  createEarlierInvocation({
    agentId: 'writer',
    eventId: 'go',
    work: { log },
    children,
    afterCrash,
  });

/** Whether `invocation` finds an emit of `name` in the log. */
const hasEmitted = (invocation: EarlierInvocation, now: Step): boolean => {
  const publish = vi.fn();
  invocation.emit(now, publish);
  return publish.mock.calls.length === 0;
};
const step = (name: string, toolCallId?: string, payload: unknown = {}): Step => ({
  name,
  toolCallId,
  payload,
});

describe('what an agent did with an event before', () => {
  it('is found once', () => {
    const invocation = earlier([did('a'), did('b'), did('a')]);
    const now = ['a', 'a', 'a', 'b', 'c'].map((name) => hasEmitted(invocation, step(name)));
    expect(now).toEqual([true, true, false, true, false]);
    expect(invocation.differences()).toEqual([]);
  });

  it('is looked for in each call of a tool by itself', () => {
    const invocation = earlier([did('a', { toolCallId: 'x' }), did('a')]);
    const now = [undefined, undefined, 'x', 'x'].map((call) =>
      hasEmitted(invocation, step('a', call)),
    );
    expect(now).toEqual([true, false, true, false]);
  });

  it('is not what others did, or what the runtime said', () => {
    const invocation = earlier([
      did('a', { agentId: 'editor' }),
      did('a', { causationId: 'other' }),
      did('a', { agentId: undefined }),
      did('m4trix:fold.checkpoint'),
    ]);
    expect(hasEmitted(invocation, step('a'))).toBe(false);
    expect(hasEmitted(invocation, step('m4trix:fold.checkpoint'))).toBe(false);
    expect(invocation.asked(step('a'))).toBeUndefined();
  });

  it('counts with another payload too, and the names of those are known', () => {
    const invocation = earlier([did('a'), did('b')]);
    expect(hasEmitted(invocation, step('a', undefined, { n: 1 }))).toBe(true);
    expect(invocation.differences()).toEqual([{ did: 'emitted', name: 'a', isNew: false }]);
  });

  it('has its asks apart from its emits, also of the same event', () => {
    // An event with the correlation of the ask that the agent handles is no request.
    const [q1, plain, q2] = [
      asked('q', 'q1'),
      did('q', { correlationId: 'outer' }),
      asked('q', 'q2', { toolCallId: 'x' }),
    ];
    const invocation = earlier([q1, plain, q2]);
    expect(invocation.asks).toEqual(['q1', 'q2']);
    expect(invocation.asked(step('q'))?.it).toBe(q1);
    expect(invocation.asked(step('q'))).toBeUndefined();
    expect(invocation.asked(step('q', 'x'))?.it).toBe(q2);
    expect(hasEmitted(invocation, step('q'))).toBe(true);
    expect(hasEmitted(invocation, step('q'))).toBe(false);
  });

  it('has an ask with nearly the same payload when they came one after the other', () => {
    const request = (id: string, n: number) => ({ ...asked('q', id), payload: { n, m: 1 } });
    const [q1, q2] = [request('q1', 1), request('q2', 2)];
    const answer = (id: string) => did('r', { agentId: 'editor', correlationId: id });
    const now = step('q', undefined, { n: 3, m: 1 });
    const inTurn = earlier([q1, answer('q1'), q2]);
    expect(inTurn.asked(now)).toMatchObject({ it: { meta: { eventId: 'q1' } }, isOther: true });
    expect(inTurn.asked(now)).toMatchObject({ it: { meta: { eventId: 'q2' } }, isOther: true });
    // Nobody knows which one of them it is.
    const atOnce = earlier([q1, q2, answer('q1'), answer('q2')]);
    expect(atOnce.asked(now)).toBeUndefined();
    expect(atOnce.asked(step('q', undefined, q2.payload))?.it).toBe(q2);
    expect(atOnce.differences()).toEqual([{ did: 'asked', name: 'q', isNew: true }]);
  });

  it('has the runs it began, each kind by itself', () => {
    const children = [
      child('one', {}),
      child('detached', { payload: { detached: true } }),
      child('two', {}),
      child('of a tool', { meta: { toolCallId: 'x' } }),
      child('of another agent', { payload: { agentId: 'editor' } }),
      child('of another event', { meta: { causationId: 'other' } }),
      child('awaited', { isAwaited: true }),
    ];
    const { begun } = earlier([], { children });
    const next = (kind: RunKind, call?: string) => begun(step('dig', call), kind)?.it;
    expect(next('start')).toBe(children[0]);
    expect(next('start')).toBe(children[2]);
    expect(next('start')).toBeUndefined();
    expect(next('detached')).toBe(children[1]);
    expect(next('detached')).toBeUndefined();
    expect(next('start', 'x')).toBe(children[3]);
    expect(next('run')).toBe(children[6]);
  });

  it('has a run with nearly the same event when they came one after the other', () => {
    const children = ['one', 'two'].map((id, n) =>
      child(id, { isAwaited: true, start: { eventId: id, payload: { n, m: 1 } } }),
    );
    const said = (name: string, runId: string): StoredEvent => ({
      name,
      meta: { ...ids },
      payload: { runId },
    });
    const { childStarted, childEnded } = RunLifecycleEvent;
    const [begin1, end1, begin2] = [
      said(childStarted, 'one'),
      said(childEnded, 'one'),
      said(childStarted, 'two'),
    ];
    const now = step('dig', undefined, { n: 5, m: 1 });
    const inTurn = earlier([begin1, end1, begin2], { children });
    expect(inTurn.begun(now, 'run')).toEqual({ it: children[0], isOther: true });
    const atOnce = earlier([begin1, begin2, end1], { children });
    expect(atOnce.begun(now, 'run')).toBeUndefined();
    const difference = { did: 'began a run with', name: 'dig', isNew: true };
    expect(atOnce.differences()).toEqual([difference]);
    // One that the log does not know of yet is the last one.
    const unsaid = earlier([begin1, end1], { children });
    expect(unsaid.begun(now, 'run')).toEqual({ it: children[0], isOther: true });
  });

  it('says which runs it waited for and has not come to again', () => {
    const children = [
      child('came to', { isAwaited: true }),
      child('not awaited', {}),
      child('left', { isAwaited: true }),
    ];
    const { begun, unclaimed } = earlier([], { children });
    begun(step('dig'), 'run');
    expect(unclaimed()).toEqual([children[2]]);
  });

  it('is only what its tools did when it continues', () => {
    const of = { toolCallId: 'x' };
    const log = [did('a'), did('a', of), asked('q', 'q1'), asked('q', 'q2', of)];
    const children = [child('own', {}), child('of a tool', { meta: of })];
    const invocation = createEarlierInvocation({
      agentId: 'writer',
      eventId: 'go',
      work: { log },
      children,
      afterCrash: 'continue',
    });
    expect(hasEmitted(invocation, step('a'))).toBe(false);
    expect(hasEmitted(invocation, step('a', 'x'))).toBe(true);
    expect(invocation.asked(step('q'))).toBeUndefined();
    expect(invocation.asked(step('q', 'x'))?.it).toBe(log[3]);
    expect(invocation.begun(step('dig'), 'start')).toBeUndefined();
    expect(invocation.begun(step('dig', 'x'), 'start')?.it).toBe(children[1]);
    // It waits for none of them any more, all the same.
    expect(invocation.asks).toEqual(['q1', 'q2']);
  });
});

describe('isAsk', () => {
  it('knows the request of an ask by its two ids', () => {
    expect(isAsk(asked('q', 'q1'))).toBe(true);
    expect(isAsk(did('a', { correlationId: 'q1' }))).toBe(false);
    expect(isAsk(did('a'))).toBe(false);
    // One from outside may say anything.
    expect(isAsk(asked('q', 'q1', { agentId: undefined }))).toBe(false);
    expect(isAsk({ name: 'a', meta: { ...ids, agentId: 'x' }, payload: {} })).toBe(false);
  });
});

describe('the difference log', () => {
  it('warns once for each event that is another one, and names ctx.once', () => {
    const warn = vi.fn();
    const tell = createDifferenceLog({ agentId: 'writer', runId: 'r', logger: { warn } });
    const emitted = { did: 'emitted', name: 'draft', isNew: false } as const;
    tell(emitted);
    tell(emitted);
    tell({ did: 'asked', name: 'question', isNew: true });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /agent "writer" emitted "draft" once more after a crash.*The stored one counts.*ctx\.once\(key, fn\)/s,
      ),
      { event: 'draft', agentId: 'writer', runId: 'r' },
    );
    expect(warn.mock.calls[1]?.[0]).toMatch(/asked "question".*It is new, beside the one/);
  });
});
