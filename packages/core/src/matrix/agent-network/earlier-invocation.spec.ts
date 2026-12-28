import { Result } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  createComparison,
  createEarlierInvocation,
  type EarlierChild,
  isAsk,
} from './earlier-invocation.js';
import { type ChildStartedEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import { NotJsonCompatibleError } from './stored-payload.js';
import type { StoredEvent } from './stores/agent-network-store.js';

const ids = { runId: 'r', contextId: 'c' };
let count = 0;
/** What `writer` did while it handled the event `go`. */
const did = (name: string, meta: object = {}): StoredEvent => ({
  name,
  meta: { ...ids, eventId: `e${++count}`, agent: 'writer', causationId: 'go', ...meta },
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
    payload: { runId, contextId: runId, event: 'dig', agent: 'writer', ...payload },
  } as ChildStartedEnvelope,
  start: { eventId: `start of ${runId}` },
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

describe('what an agent did with an event before', () => {
  it('is found by its name, one after the other', () => {
    const [a1, b1, a2] = [did('a'), did('b'), did('a')];
    const { emitted } = earlier([a1, b1, a2]);
    expect(emitted('a', undefined)).toBe(a1);
    expect(emitted('a', undefined)).toBe(a2);
    expect(emitted('b', undefined)).toBe(b1);
    expect(emitted('a', undefined)).toBeUndefined();
    expect(emitted('c', undefined)).toBeUndefined();
  });

  it('is counted for each call of a tool by itself', () => {
    const [own, x, y] = [did('a'), did('a', { toolCallId: 'x' }), did('a', { toolCallId: 'y' })];
    const { emitted } = earlier([x, own, y]);
    expect(emitted('a', 'y')).toBe(y);
    expect(emitted('a', undefined)).toBe(own);
    expect(emitted('a', 'x')).toBe(x);
    expect(emitted('a', 'x')).toBeUndefined();
  });

  it('is not what others did, or what the runtime said', () => {
    const { emitted, asked: request } = earlier([
      did('a', { agent: 'editor' }),
      did('a', { causationId: 'other' }),
      did('a', { agent: undefined }),
      did('m4trix:fold.checkpoint'),
    ]);
    expect(emitted('a', undefined)).toBeUndefined();
    expect(emitted('m4trix:fold.checkpoint', undefined)).toBeUndefined();
    expect(request('a', undefined)).toBeUndefined();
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
    expect(invocation.asked('q', undefined)).toBe(q1);
    expect(invocation.asked('q', undefined)).toBeUndefined();
    expect(invocation.asked('q', 'x')).toBe(q2);
    expect(invocation.emitted('q', undefined)).toBe(plain);
  });

  it('has the runs it began, detached ones by themselves', () => {
    const children = [
      child('one', {}),
      child('detached', { payload: { detached: true } }),
      child('two', {}),
      child('of a tool', { meta: { toolCallId: 'x' } }),
      child('of another agent', { payload: { agent: 'editor' } }),
      child('of another event', { meta: { causationId: 'other' } }),
    ];
    const { begun } = earlier([], { children });
    const next = (isDetached: boolean, call?: string) => begun('dig', call, { isDetached });
    expect(next(false)).toBe(children[0]);
    expect(next(false)).toBe(children[2]);
    expect(next(false)).toBeUndefined();
    expect(next(true)).toBe(children[1]);
    expect(next(true)).toBeUndefined();
    expect(next(false, 'x')).toBe(children[3]);
  });

  it('says which runs it waited for and has not come to again', () => {
    const children = [
      child('came to', { isAwaited: true }),
      child('not awaited', {}),
      child('left', { isAwaited: true }),
    ];
    const { begun, unclaimed } = earlier([], { children });
    begun('dig', undefined, { isDetached: false });
    expect(unclaimed()).toEqual([children[2]]);
  });

  it('is only what its tools did when it continues', () => {
    const of = { toolCallId: 'x' };
    const log = [did('a'), did('a', of), asked('q', 'q1'), asked('q', 'q2', of)];
    const children = [child('own', {}), child('of a tool', { meta: of })];
    const {
      emitted,
      asked: request,
      begun,
      asks,
    } = createEarlierInvocation({
      agentId: 'writer',
      eventId: 'go',
      work: { log },
      children,
      afterCrash: 'continue',
    });
    expect(emitted('a', undefined)).toBeUndefined();
    expect(emitted('a', 'x')).toBe(log[1]);
    expect(request('q', undefined)).toBeUndefined();
    expect(request('q', 'x')).toBe(log[3]);
    expect(begun('dig', undefined, { isDetached: false })).toBeUndefined();
    expect(begun('dig', 'x', { isDetached: false })).toBe(children[1]);
    // It waits for none of them any more, all the same.
    expect(asks).toEqual(['q1', 'q2']);
  });
});

describe('isAsk', () => {
  it('knows the request of an ask by its two ids', () => {
    expect(isAsk(asked('q', 'q1'))).toBe(true);
    expect(isAsk(did('a', { correlationId: 'q1' }))).toBe(false);
    expect(isAsk(did('a'))).toBe(false);
    // One from outside may say anything.
    expect(isAsk(asked('q', 'q1', { agent: undefined }))).toBe(false);
    expect(isAsk({ name: 'a', meta: { ...ids, agent: 'x' }, payload: {} })).toBe(false);
  });
});

describe('the comparison of what an agent does with what is stored of it', () => {
  const create = (storedCopyOf?: () => Result.Result<StoredEvent, NotJsonCompatibleError>) => {
    const warn = vi.fn();
    const compare = createComparison({
      agentId: 'writer',
      runId: 'r',
      payloads: { storedCopyOf: storedCopyOf ?? ((event) => Result.succeed(event as StoredEvent)) },
      logger: { warn },
    });
    return { warn, compare };
  };
  const now = (payload: unknown, name = 'draft') => ({ name, meta: ids, payload });

  it('says nothing when it is the same, whatever the order of the keys', () => {
    const { warn, compare } = create();
    compare('emitted', { payload: { a: 1, b: [2] } }, now({ b: [2], a: 1 }));
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once for each event that is different, and names ctx.once', () => {
    const { warn, compare } = create();
    compare('emitted', { payload: { n: 1 } }, now({ n: 2 }));
    compare('emitted', { payload: { n: 1 } }, now({ n: 3 }));
    compare('asked', { payload: { n: 1 } }, now({ n: 2 }, 'question'));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /agent "writer" emitted "draft" once more after a crash.*The one that is stored counts.*ctx\.once\(key, fn\)/s,
      ),
      { event: 'draft', agentId: 'writer', runId: 'r' },
    );
    expect(warn.mock.calls[1]?.[0]).toContain('asked "question"');
  });

  it('leaves out what is no JSON: nobody could store that', () => {
    const { warn, compare } = create(() =>
      Result.fail(new NotJsonCompatibleError('payload', 'a function')),
    );
    compare(
      'emitted',
      { payload: {} },
      now(() => {}),
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
