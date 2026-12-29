import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { AfterCrash } from '../after-crash.js';
import { Agent } from '../agent.js';
import type { AgentInbox } from '../inbox.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { letTimePass } from './fake-clock.spec-helper.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  SECOND,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/** What an agent was told by its inbox, it is told again when it runs again after a crash. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Msg = AgentNetworkEvent.of('msg', S.Struct({ text: S.String }));
const Other = AgentNetworkEvent.of('other', S.Struct({ text: S.String }));
const Hint = AgentNetworkEvent.of('hint', S.Struct({ text: S.String }), { transient: true });
const Said = AgentNetworkEvent.of('said', S.Struct({ to: S.String }));

const forever = () => new Promise<void>(() => {});
type Message = { readonly name: string; readonly payload: { readonly text: string } };
type Clerk = {
  readonly trigger: string;
  readonly inbox: AgentInbox<Message>;
  readonly say: (to: string) => void;
  readonly once: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
};
/** `[text, ms]`: a message, and when it is sent. */
type Sent = readonly [text: string, at: number, event?: typeof Msg | typeof Other | typeof Hint];

/** One agent sends messages, and the clerk does what `work` says with them. */
const agents = (
  sent: readonly Sent[],
  work: (clerk: Clerk) => Promise<void>,
  { parallel = 1, afterCrash = 'rerun' as AfterCrash } = {},
) => [
  Agent.of('sender')
    .listensTo([Go])
    .emits([Msg, Other, Hint])
    .logic(async ({ emit }) => {
      const begun = Date.now();
      for (const [text, at, event = Msg] of sent) {
        await wait0(begun + at - Date.now());
        emit(event.make({ text }));
      }
    }),
  Agent.of('clerk')
    .listensTo([Msg, Other, Hint])
    .emits([Said])
    .parallel(parallel)
    .afterCrash(afterCrash)
    .logic(({ triggerEvent, inbox, emit, once }) =>
      work({
        trigger: triggerEvent.payload.text,
        inbox: inbox as AgentInbox<Message>,
        say: (to) => emit(Said.make({ to })),
        once,
      }),
    ),
];
const wait0 = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
const textsOf = (messages: ReadonlyArray<{ payload: { text: string } }>) =>
  messages.map(({ payload }) => payload.text);

const saidIn = (events: readonly StoredEvent[]): string[] =>
  events.filter(({ name }) => name === 'said').map(({ payload }) => (payload as { to: string }).to);

/** Kills the process that begins once `isThere`, or at a call of the store, and lets another go on. */
async function crash(
  servers: Deployment,
  before: ReturnType<typeof agents>,
  when: (() => unknown) | DieAt,
  after: ReturnType<typeof agents>,
) {
  const isCall = when.length > 0;
  const first = await servers.start(before, isCall ? { dieAt: when as DieAt } : {});
  await first.app.start(Go.make({}), { contextId, runId: 'r' });
  if (isCall) await waitUntil(() => expect(first.isDead()).toBe(true));
  else {
    await waitUntil(when as () => unknown);
    await wait(SECOND);
    first.kill();
  }
  const next = await servers.start(after);
  await untilOver(servers, 'r');
  return { first, next, said: saidIn(await servers.events()) };
}

describe('an agent with an inbox whose process dies while it is at work', () => {
  const sent: readonly Sent[] = [
    ['zero', 0],
    ['one', 0],
    ['two', 0],
    ['three', 100],
  ];

  it('gets the same messages again, and the next ones after that', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const work =
      (save: () => Promise<void>) =>
      async ({ trigger, inbox, say, once }: Clerk) => {
        await wait0(50);
        say([trigger, ...textsOf(inbox.take())].join('+'));
        await once('save', save);
      };
    const { said, next } = await crash(
      servers,
      agents(sent, work(save)),
      () => expect(save).toHaveBeenCalled(),
      agents(
        sent,
        work(async () => {}),
      ),
    );
    expect(said).toEqual(['zero+one+two', 'three']);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('is told again that nothing was there', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const work =
      (save: () => Promise<void>) =>
      async ({ trigger, inbox, say, once }: Clerk) => {
        await wait0(20);
        say(inbox.has([Msg]) ? `${trigger}, wait` : `${trigger}, done`);
        await once('save', save);
        say(`bye ${trigger} (${textsOf(inbox.take()).join('+')})`);
      };
    const { said } = await crash(
      servers,
      agents([sent[0] as Sent, sent[3] as Sent], work(save)),
      () => expect(save).toHaveBeenCalled(),
      agents(
        [sent[0] as Sent, sent[3] as Sent],
        work(async () => {}),
      ),
    );
    // What came after that it gets where it asks next.
    expect(said).toEqual(['zero, done', 'bye zero (three)']);
  });

  it('gets a message again that steered its run', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const work =
      (save: () => Promise<void>) =>
      async ({ trigger, inbox, say, once }: Clerk) => {
        await wait0(100);
        say([trigger, ...textsOf(inbox.take())].join('+'));
        await once('save', save);
      };
    const first = await servers.start(agents([], work(save)));
    await first.app.start(Msg.make({ text: 'zero' }), { contextId, runId: 'r' });
    await wait(50);
    const steering = { contextId, runId: 's', whenBusy: 'steer' } as const;
    void first.app.start(Msg.make({ text: 'one' }), steering);
    await waitUntil(() => expect(save).toHaveBeenCalled());
    await wait(SECOND);
    first.kill();
    const next = await servers.start(
      agents(
        [],
        work(async () => {}),
      ),
    );
    await untilOver(servers, 'r');
    expect(saidIn(await servers.events())).toEqual(['zero+one']);
    expect((await servers.log()).filter((name) => name === 'msg')).toHaveLength(2);
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('finds all that it has not taken when it asks for that at once', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const work =
      (ms: number, save: () => Promise<void>) =>
      async ({ trigger, inbox, say, once }: Clerk) => {
        if (ms > 0) await wait0(ms);
        if (inbox.has()) say(`${trigger} and more`);
        if (ms > 0) await once('save', save);
        say(`${inbox.take().length} more`);
      };
    const many = Array.from({ length: 800 }, (_, i): Sent => [String(i), 0]);
    const { said } = await crash(
      servers,
      agents(many, work(100, save)),
      async () => {
        expect(save).toHaveBeenCalled();
        expect((await servers.log()).filter((name) => name === 'msg')).toHaveLength(800);
      },
      agents(many, work(0, forever)),
    );
    expect(said).toEqual(['0 and more', '799 more']);
  });

  it('is told so before a function runs that may be about these messages', async () => {
    const servers = deployment();
    const paid: string[] = [];
    const work = async ({ trigger, inbox, say, once }: Clerk) => {
      await wait0(trigger === 'zero' ? 50 : 0);
      const texts = [trigger, ...textsOf(inbox.take())].join('+');
      await once('pay', async () => void paid.push(texts));
      say(texts);
    };
    const isPaid: DieAt = ({ name, args }) =>
      name === 'runs.note' && String(args[1]).includes('once') ? 'before' : undefined;
    const { said } = await crash(servers, agents(sent, work), isPaid, agents(sent, work));
    expect(paid.slice(0, 2)).toEqual(['zero+one+two', 'zero+one+two']);
    expect(said).toEqual(['zero+one+two', 'three']);
  });

  it('gets what is there now when it asks for something else than before', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const { said } = await crash(
      servers,
      agents(sent, async ({ trigger, inbox, say, once }) => {
        await wait0(50);
        say([trigger, ...textsOf(inbox.take())].join('+'));
        await once('save', save);
      }),
      () => expect(save).toHaveBeenCalled(),
      // Another version of the app: it takes one kind only, and answers each message by itself.
      agents(sent, async ({ trigger, inbox, say, once }) => {
        await once('wait', () => wait0(1_000));
        for (const text of [trigger, ...textsOf(inbox.take([Msg]))]) say(`one answer to ${text}`);
      }),
    );
    expect(said).toEqual([
      'zero+one+two',
      ...['one answer to one', 'one answer to two', 'one answer to three'],
    ]);
  });

  it('gets as its next events what it does not take this time', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const { said } = await crash(
      servers,
      agents(sent, async ({ trigger, inbox, say, once }) => {
        await wait0(50);
        say([trigger, ...textsOf(inbox.take())].join('+'));
        await once('save', save);
      }),
      () => expect(save).toHaveBeenCalled(),
      agents(sent, async ({ trigger, say }) => say(trigger)),
    );
    expect(said).toEqual(['zero+one+two', 'one', 'two', 'three']);
  });

  it('gets them also when it does several things at once', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const begun: string[] = [];
    const work =
      (save: () => Promise<void>) =>
      async ({ trigger, inbox, say, once }: Clerk) => {
        begun.push(trigger);
        if (trigger === 'zero') {
          await wait0(50);
          say([trigger, ...textsOf(inbox.take())].join('+'));
          await once('save', save);
        } else {
          say(trigger);
          // Both of its hands are full while the next ones come.
          if (trigger === 'busy') await wait0(200);
        }
      };
    const all: readonly Sent[] = [
      ['zero', 0],
      ['busy', 0],
      ['one', 10],
      ['two', 10],
    ];
    const { said } = await crash(
      servers,
      agents(all, work(save), { parallel: 2 }),
      () => expect(save).toHaveBeenCalled(),
      agents(
        all,
        work(async () => {}),
        { parallel: 2 },
      ),
    );
    expect(said).toEqual(['busy', 'zero+one+two']);
    expect(begun).toEqual(['zero', 'busy', 'zero']);
  });

  it('is not told of a transient event again, as nobody has that any more', async () => {
    const servers = deployment();
    const save = vi.fn(forever);
    const all: readonly Sent[] = [
      ['zero', 0],
      ['psst', 10, Hint],
      ['one', 10],
    ];
    const got: string[] = [];
    const work =
      (save: () => Promise<void>) =>
      async ({ trigger, inbox, once }: Clerk) => {
        await wait0(50);
        got.push(`${trigger}: ${inbox.has([Hint])} ${textsOf(inbox.take()).join('+')}`);
        await once('save', save);
      };
    await crash(
      servers,
      agents(all, work(save)),
      () => expect(save).toHaveBeenCalled(),
      agents(
        all,
        work(async () => {}),
      ),
    );
    expect(got).toEqual(['zero: true psst+one', 'zero: false one']);
  });

  it('is told the same in a third process, with all that came since', async () => {
    const servers = deployment();
    const [save, print] = [vi.fn(forever), vi.fn(forever)];
    const now = async () => {};
    const work =
      (save: () => Promise<void>, print: () => Promise<void>) =>
      async ({ trigger, inbox, say, once }: Clerk) => {
        await wait0(50);
        say([trigger, ...textsOf(inbox.take())].join('+'));
        await once('save', save);
        const more = textsOf(inbox.take());
        if (more.length > 0) say(more.join('+'));
        await once('print', print);
        say(`bye ${trigger} ${inbox.has()}`);
      };
    const late: readonly Sent[] = [...sent, ['four', 60 * SECOND]];
    const first = await servers.start(agents(late, work(save, now)));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(save).toHaveBeenCalled());
    await wait(SECOND);
    first.kill();
    const second = await servers.start(agents(late, work(now, print)));
    await soon(vi.waitFor(() => expect(print).toHaveBeenCalled(), { timeout: 120_000 }));
    await wait(120 * SECOND);
    second.kill();
    await servers.start(agents(late, work(now, now)));
    await untilOver(servers, 'r');
    const said = saidIn(await servers.events());
    expect(said.slice(0, 3)).toEqual(['zero+one+two', 'three', 'bye zero true']);
    expect(said.slice(3)).toEqual(['four', 'bye four false']);
  });
});

describe('what an inbox costs', () => {
  const notesOf = async (
    work: (clerk: Clerk) => Promise<void>,
    options?: Parameters<typeof agents>[2],
  ) => {
    const servers = deployment();
    const calls: string[] = [];
    const { app } = await servers.start(
      agents(
        [
          ['zero', 0],
          ['one', 0],
        ],
        work,
        options,
      ),
      {
        dieAt: ({ name, args }) => {
          if (name === 'runs.note') calls.push((JSON.parse(String(args[1])) as string[])[0] ?? '');
          return undefined;
        },
      },
    );
    const run = await app.start(Go.make({}), { contextId, runId: 'r' });
    await letTimePass(run.outcome());
    return calls.filter((kind) => kind !== 'handled');
  };
  const twice = async ({ inbox, say }: Clerk) => {
    await wait0(50);
    for (let i = 0; i < 100; i++) inbox.has();
    say(textsOf(inbox.take()).join('+'));
    say('and more');
    inbox.has();
  };

  it('is one note for all that it says before the agent does something', async () => {
    expect(await notesOf(twice)).toEqual(['told']);
  });

  it.each<AfterCrash>([
    'continue',
    'fail',
  ])('is nothing for an agent that is not told it again (%s)', async (afterCrash) => {
    const kinds = await notesOf(twice, { afterCrash });
    expect(kinds).not.toContain('told');
  });

  it('is nothing for one that does not look into it', async () => {
    expect(await notesOf(async ({ trigger, say }) => say(trigger))).toEqual([]);
  });
});
