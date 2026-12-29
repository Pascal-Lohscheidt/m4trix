import { describe, expect, it, vi } from 'vitest';
import { inboxFrom } from '../inbox.js';
import type { Envelope } from './envelope.js';
import { ConversationBusyError } from './run-errors.js';
import { createTold, type EarlierTold, type ToldNote, takenIn } from './told.js';

const event = (id: string, name = 'msg', meta: object = {}): Envelope => ({
  name,
  meta: { runId: 'r', contextId: 'c', eventId: id, ...meta },
  payload: {},
});
/** `held`: what it had taken and may take again, as the process that carries its run on has it. */
const toldWith = (
  waiting: Envelope[] = [],
  { notes = [], held = [] }: { notes?: readonly ToldNote[]; held?: readonly Envelope[] } = {},
  write = async (_n: number): Promise<void> => {},
) => {
  const earlier: EarlierTold = {
    notes,
    held: new Map(held.map((it) => [it.meta.eventId ?? '', { envelope: it, channels: ['main'] }])),
  };
  const written: Array<[number, ToldNote]> = [];
  const onTaken = vi.fn();
  const told = createTold({
    earlier: notes.length > 0 ? earlier : undefined,
    isTransient: (name) => name === 'hint',
    onTaken,
    write: (note, n) => {
      written.push([n, note]);
      return write(n);
    },
  });
  const inbox = told.inbox(inboxFrom(waiting), () => false);
  return { told, inbox, written, onTaken };
};
const ids = (events: readonly Envelope[]) => events.map(({ meta }) => meta.eventId);
const Msg = { name: 'msg' } as never;
const Other = { name: 'other' } as never;

describe('what an inbox says for the first time', () => {
  it('is what there is, and one note says all of it', async () => {
    const { told, inbox, written } = toldWith([event('a'), event('b', 'other'), event('c')]);
    expect(inbox.has()).toBe(true);
    expect(ids(inbox.peek([Msg]))).toEqual(['a', 'c']);
    expect(ids(inbox.take([Msg]))).toEqual(['a', 'c']);
    expect(ids(inbox.take())).toEqual(['b']);
    expect(ids(inbox.take())).toEqual([]);
    expect(written).toEqual([]);
    await told.keep();
    expect(written).toEqual([
      [
        0,
        {
          inbox: [
            { call: 'has', said: [{ is: true }] },
            { call: 'peek', only: ['msg'], said: [{ is: ['a', 'c'] }] },
            { call: 'take', only: ['msg'], said: [{ is: ['a', 'c'] }] },
            { call: 'take', said: [{ is: ['b'] }, { is: [] }] },
          ],
        },
      ],
    ]);
    expect(takenIn(written.map(([, note]) => note))).toEqual(['a', 'c', 'b']);
  });

  it('is counted when it is the same again and again', async () => {
    const { told, inbox, written } = toldWith();
    for (let i = 0; i < 1_000; i++) inbox.has();
    await told.keep();
    expect(written).toEqual([
      [0, { inbox: [{ call: 'has', said: [{ is: false, times: 1_000 }] }] }],
    ]);
  });

  it('is not noted twice, and never without anything new', async () => {
    const never = new Promise<void>(() => {});
    const write = async (n: number): Promise<void> => (n === 3 ? never : undefined);
    const { told, inbox, written } = toldWith([], {}, write);
    expect(told.keep()).toBeUndefined();
    inbox.has();
    const kept = told.keep();
    // It is still on its way: who asks now has to wait for it, too.
    expect(told.keep()).toBe(kept);
    await kept;
    expect(told.keep()).toBeUndefined();
    inbox.has();
    await told.keep();
    inbox.has();
    const first = told.keep();
    inbox.has();
    const second = told.keep();
    await first;
    expect(told.keep()).toBe(second);
    expect(written.map(([n]) => n)).toEqual([0, 1, 2, 3]);
  });

  it('is noted without what no other process can find', async () => {
    const { told, inbox, written } = toldWith([event('psst', 'hint')]);
    expect(inbox.has()).toBe(true);
    expect(ids(inbox.take())).toEqual(['psst']);
    await told.keep();
    expect(written[0]?.[1].inbox).toEqual([
      { call: 'has', said: [{ is: false }] },
      { call: 'take', said: [{ is: [] }] },
    ]);
  });

  it('is nothing for an agent whose run is over', () => {
    const { told } = toldWith();
    const inbox = told.inbox(inboxFrom([event('a')]), () => true);
    expect([inbox.has(), inbox.peek(), inbox.take()]).toEqual([false, [], []]);
    expect(told.keep()).toBeUndefined();
  });
});

describe('what an inbox says when the logic runs again', () => {
  const notes: ToldNote[] = [
    {
      inbox: [
        { call: 'has', said: [{ is: false, times: 2 }, { is: true }] },
        { call: 'peek', said: [{ is: ['a', 'gone'] }] },
        { call: 'take', said: [{ is: ['a'] }] },
      ],
    },
    { inbox: [{ call: 'take', said: [{ is: ['b'] }] }] },
  ];
  const held = [event('a'), event('b')];

  it('is the same, and then what is there now', async () => {
    const { told, inbox, written, onTaken } = toldWith([event('c')], { notes, held });
    expect([inbox.has(), inbox.has(), inbox.has()]).toEqual([false, false, true]);
    expect(ids(inbox.peek())).toEqual(['a']);
    expect(ids(inbox.take())).toEqual(['a']);
    expect(ids(inbox.take())).toEqual(['b']);
    expect(onTaken.mock.calls).toEqual([['a'], ['b']]);
    // Nothing new was said until here.
    expect(told.keep()).toBeUndefined();
    expect(ids(inbox.take())).toEqual(['c']);
    expect(inbox.has()).toBe(false);
    await told.keep();
    expect(written).toEqual([
      [
        2,
        {
          inbox: [
            { call: 'take', said: [{ is: ['c'] }] },
            { call: 'has', said: [{ is: false }] },
          ],
        },
      ],
    ]);
    expect(told.leave()).toEqual([]);
  });

  it('is what is there now for a logic that asks in another way', () => {
    const { told, inbox } = toldWith([event('c'), event('d', 'other')], { notes, held });
    expect(inbox.has([Msg])).toBe(true);
    expect(ids(inbox.peek([Msg]))).toEqual(['a', 'b', 'c']);
    expect(ids(inbox.take([Other]))).toEqual(['d']);
    expect(told.leave().map(({ envelope }) => envelope.meta.eventId)).toEqual(['a', 'b']);
    expect(told.leave()).toEqual([]);
    expect(ids(inbox.take([Msg]))).toEqual(['c']);
  });

  it('is nothing in place of an event that nobody has any more', () => {
    const { inbox, onTaken } = toldWith([event('c')], { notes, held: [event('b')] });
    expect(ids(inbox.take())).toEqual([]);
    expect(ids(inbox.take())).toEqual(['b']);
    expect(onTaken.mock.calls).toEqual([['b']]);
  });
});

describe('what else a logic is told', () => {
  it('is that nobody answered in time', async () => {
    const { told, written } = toldWith();
    told.timedOut('q');
    expect(told.hasTimedOut('q')).toBe(false);
    await told.keep();
    expect(written).toEqual([[0, { timedOut: ['q'] }]]);
    expect(toldWith([], { notes: [{ timedOut: ['q'] }] }).told.hasTimedOut('q')).toBe(true);
  });

  it('is that a conversation was busy, once for each time', async () => {
    const begins = { event: 'dig', contextId: 'a' };
    const { told, written } = toldWith();
    const busy = new ConversationBusyError('a', 'first', 'it is said so');
    told.refused(begins, busy);
    told.refused(begins, new Error('something else'));
    expect(told.refusalOf(begins)).toBeUndefined();
    await told.keep();
    const { told: again } = toldWith([], { notes: written.map(([, note]) => note) });
    expect(again.refusalOf({ ...begins, contextId: 'b' })).toBeUndefined();
    expect(again.refusalOf({ ...begins, toolCallId: 'call' })).toBeUndefined();
    expect(again.refusalOf({ ...begins, event: 'cut' })).toBeUndefined();
    const error = again.refusalOf(begins);
    expect(error).toBeInstanceOf(ConversationBusyError);
    expect(error).toMatchObject({ contextId: 'a', runId: 'first', message: busy.message });
    expect(again.refusalOf(begins)).toBeUndefined();
  });
});
