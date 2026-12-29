import { describe, expect, it } from 'vitest';
import {
  carriedNote,
  isGivenBack,
  isNoted,
  lastedNote,
  type Past,
  pastOf,
  readNote,
  storedIn,
} from './crashes-in-vain.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import type { RunRecord } from './stores/run-ledger.js';

type Note = ReturnType<typeof readNote>;
const had = (stored: number, ended = 0) => ({ stored, ended });
const runAt = (epoch: number, crashes: number) => ({ epoch, crashes }) as RunRecord;

describe('storedIn', () => {
  const event = (name: string, eventId: string, meta = {}, payload = {}): StoredEvent => ({
    name,
    meta: { runId: 'r', contextId: 'c', eventId, ts: 0, depth: 0, ...meta },
    payload,
  });

  it('counts what agents have done, and what the runtime says of them', () => {
    const log = [
      event('dig', 'start', { agentId: 'boss' }),
      event('also', 'e1'),
      event('m4trix:run.recovered', 'e2'),
      event('m4trix:child.ended', 'e3', {}, { detached: true }),
      event('dug', 'e4', { agentId: 'digger' }),
      event('m4trix:agent.error', 'e5'),
      event('m4trix:child.started', 'e6'),
      event('m4trix:child.ended', 'e7'),
    ];
    expect(storedIn(log, [], 'start')).toBe(4);
  });

  it('counts their notes, and not those of who carried the run on, or of what they used', () => {
    const run = runAt(2, 1);
    const notes = [
      { id: '["handled","digger","e1"]', value: {} },
      { id: 'of a later version', value: {} },
      ...[readNote(run), carriedNote(run, had(1)), lastedNote(run)],
      { id: '["spent",1]', value: { by: [] } },
    ];
    expect(storedIn([], notes, 'start')).toBe(2);
  });
});

type Story = ReadonlyArray<{
  /** What it had when it was begun there; nothing where it was only read. */
  had?: ReturnType<typeof had>;
  /** It was only claimed, or nothing was noted there. */
  isLeft?: boolean;
  isReleased?: boolean;
  lasted?: boolean;
}>;
/** What there is of a run that each process of `story` has had, one after the other. */
const told = (story: Story): [run: RunRecord, notes: Note[]] => {
  const notes: Note[] = [];
  let crashes = 0;
  for (const [i, it] of story.entries()) {
    const run = runAt(i + 1, crashes);
    if (i > 0 && !it.isLeft) notes.push(readNote(run));
    if (i > 0 && it.had) notes.push(carriedNote(run, it.had));
    if (it.lasted) notes.push(lastedNote(run));
    if (!it.isReleased) crashes++;
  }
  return [runAt(story.length + 1, crashes), notes];
};
const begun = { had: had(0) };
const stopped = { had: had(0), isReleased: true };

describe('pastOf', () => {
  const past = (story: Story, now?: ReturnType<typeof had>): Past => pastOf(...told(story), now);

  it.each<[string, Parameters<typeof past>[0], ReturnType<typeof had> | undefined, Partial<Past>]>([
    ['one that got nowhere', [begun], had(0), { inVain: 1, unread: 0 }],
    ['one that stored something', [begun], had(1), { inVain: 0 }],
    ['one that saw a run of it end', [begun], had(0, 1), { inVain: 0 }],
    ['three that got nowhere', [begun, begun, begun], had(0), { inVain: 3 }],
    ['a second one that got further', [begun, begun, { had: had(2) }], had(2), { inVain: 1 }],
    ['a last one that got further', [begun, begun, begun], had(2), { inVain: 0 }],
    [
      'one whose app was stopped',
      [begun, { ...begun, isReleased: true }, begun],
      had(0),
      { inVain: 2 },
    ],
    ['one that only had claimed it', [begun, { isLeft: true }, begun], had(0), { inVain: 2 }],
    [
      'one of two, whichever that was',
      [begun, begun, { isLeft: true, isReleased: true }],
      had(0),
      { inVain: 2 },
    ],
    // It has noted nothing, as there was nothing new.
    ['one that got it from one that stopped', [stopped, { isLeft: true }], had(0), { inVain: 1 }],
    [
      'one that got further after it had it from there',
      [stopped, { isLeft: true }],
      had(1),
      { inVain: 0 },
    ],
    [
      'the ones after that as well',
      [stopped, { isLeft: true, isReleased: true }, { isLeft: true }, begun, stopped, begun],
      had(0),
      { inVain: 3 },
    ],
    [
      'one that made way for the next one',
      [begun, { ...begun, lasted: true }],
      had(0),
      { inVain: 1, lasted: 1 },
    ],
    ['two that only read it', [begun, {}, {}], had(0), { inVain: 1, unread: 2 }],
    [
      'one that only read it, and was stopped',
      [begun, {}, { isReleased: true }],
      had(0),
      { unread: 1 },
    ],
    ['one that read it, and one that began', [begun, {}, begun], had(0), { inVain: 2, unread: 0 }],
    ['one that read it, and got further then', [begun, {}, { had: had(1) }], had(1), { inVain: 1 }],
    ['three, as far as their notes say', [begun, begun, begun], undefined, { inVain: 2 }],
  ])('knows %s', (_, story, now, expected) => {
    expect(past(story, now)).toMatchObject(expected);
  });

  it('knows of a run without notes only what the ledger does', () => {
    // A process with an older version had it: nobody knows what that has done.
    expect(pastOf(runAt(3, 2), [], had(0))).toEqual({ inVain: 1, unread: 0, lasted: 0 });
    expect(pastOf(runAt(3, 2), [], had(5))).toEqual({ inVain: 0, unread: 0, lasted: 0 });
    expect(pastOf(runAt(3, 1), [], had(0))).toEqual({ inVain: 1, unread: 0, lasted: 0 });
    expect(pastOf(runAt(3, 0), [], had(0))).toEqual({ inVain: 0, unread: 0, lasted: 0 });
  });
});

describe('what is noted of a run that was handed over', () => {
  const unnoted = { isLeft: true, isReleased: true };

  it.each<[string, Story, ReturnType<typeof had>, { isGivenBack: boolean; isNoted: boolean }]>([
    ['by the one that began it', [stopped], had(0), { isGivenBack: true, isNoted: true }],
    ['when it had got further', [stopped], had(1), { isGivenBack: true, isNoted: false }],
    ['again', [stopped, unnoted, unnoted], had(0), { isGivenBack: true, isNoted: true }],
    ['and has got further', [stopped, unnoted], had(2), { isGivenBack: true, isNoted: false }],
    [
      'since that was noted',
      [stopped, { had: had(2), isReleased: true }, unnoted],
      had(2),
      { isGivenBack: true, isNoted: true },
    ],
    ['not at all', [begun], had(0), { isGivenBack: false, isNoted: false }],
    [
      'to one that has crashed',
      [stopped, { isLeft: true }],
      had(0),
      { isGivenBack: false, isNoted: false },
    ],
    // How often is to be known.
    ['after a crash', [begun, stopped], had(0), { isGivenBack: true, isNoted: false }],
    [
      'after a crash, and has got further since',
      [begun, { had: had(1), isReleased: true }, unnoted],
      had(1),
      { isGivenBack: true, isNoted: true },
    ],
    [
      'by one that has only read it, after a crash',
      [stopped, {}, { isReleased: true }],
      had(0),
      { isGivenBack: true, isNoted: false },
    ],
  ])('%s', (_, story, now, expected) => {
    const [run, notes] = told(story);
    expect({
      isGivenBack: isGivenBack(run, notes),
      isNoted: isNoted(run, notes, now),
    }).toEqual(expected);
  });
});
