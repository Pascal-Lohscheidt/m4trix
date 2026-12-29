import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { openPage, type Page } from '../io/page.spec-helper.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { type NetworkTracer, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import {
  type Context,
  Done,
  Go,
  staff,
  timeOf,
  untilAborted,
  untilLogged,
  wholeLog,
} from './handover.spec-helper.js';
import { soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  deployment,
  type ProcessOptions,
  SECOND,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger } from './stores/run-ledger.js';

/**
 * One slow tool in one chat holds up no other chat: a process that stops gives up each run as soon as
 * nothing of it is at work there any more.
 */

useFakeProcesses();

type Chat = Context & {
  readonly triggerEvent: { readonly meta: { readonly contextId: string } };
};
const chatOf = (context: Context): string => (context as Chat).triggerEvent.meta.contextId;
/** Does not heed its signal: it has its five seconds, and is left. */
const stubborn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20 * SECOND));
/** Those of the chat `slow` take their time, all others leave at once. */
const byChat = (context: Context): Promise<unknown> =>
  chatOf(context) === 'slow' ? stubborn() : untilAborted(context);

/** A process that is at work in one chat each, and one that waits for them. The run has that name. */
async function atWorkIn(
  chats: readonly string[],
  options: ProcessOptions = {},
  servers: Deployment = deployment(),
) {
  const old = await servers.start(staff('old', byChat), options);
  for (const chat of chats) await old.app.start(Go.make({}), { contextId: chat, runId: chat });
  for (const chat of chats) await untilLogged(servers, ['go', 'draft'], chat);
  const next = await servers.start(staff('new'));
  return { servers, old, next };
}

const recordOf = (servers: Deployment, chat: string) => servers.record(chat, chat);
const untilOverIn = (servers: Deployment, chat: string): Promise<void> =>
  waitUntil(async () => expect(await recordOf(servers, chat)).toMatchObject({ open: false }));
/** The next process looks for runs every two seconds. */
const SOON = 3 * SECOND;

const expectWhole = async (servers: Deployment, chat: string): Promise<void> => {
  expect(await servers.log(chat)).toEqual(wholeLog);
  expect(await recordOf(servers, chat)).toMatchObject({ epoch: 2, crashes: 0 });
};

/** What the ledger of `store` is told, by its names, such as `runs.releaseRun quick`. */
const watched = (store: AgentNetworkStore, calls: string[]): AgentNetworkStore =>
  connectionTo(store, (name, goOn, [first]) => {
    if (name.startsWith('runs.release')) {
      calls.push(
        typeof first === 'string' ? name : `${name} ${(first as { runId: string }).runId}`,
      );
    }
    return goOn();
  });

describe('a run that nothing holds up', () => {
  it('goes on elsewhere at once, whatever another chat still waits for', async () => {
    const { servers, old } = await atWorkIn(['slow', 'quick']);
    const stopped = old.app.stop();
    expect(await timeOf(() => untilOverIn(servers, 'quick'))).toBeLessThan(SOON);
    expect(await recordOf(servers, 'slow')).toMatchObject({ epoch: 1, abandoned: false });
    await soon(stopped);
    await untilOverIn(servers, 'slow');
    for (const chat of ['quick', 'slow']) await expectWhole(servers, chat);
    expect(old.error).not.toHaveBeenCalled();
  });

  it('does so when the time to drain is up', async () => {
    const { servers, old } = await atWorkIn(['slow', 'quick']);
    const stopped = old.app.stop({ drain: '3 seconds' });
    await wait(2.9 * SECOND);
    expect(await recordOf(servers, 'quick')).toMatchObject({ epoch: 1, abandoned: false });
    expect(await timeOf(() => untilOverIn(servers, 'quick'))).toBeLessThan(SOON);
    await soon(stopped);
    await untilOverIn(servers, 'slow');
    for (const chat of ['quick', 'slow']) await expectWhole(servers, chat);
  });

  it('does so from one process to the next, also as one that was carried on', async () => {
    const servers = deployment();
    const first = await servers.start(staff('first', byChat));
    for (const chat of ['slow', 'quick']) {
      await first.app.start(Go.make({}), { contextId: chat, runId: chat });
      await untilLogged(servers, ['go', 'draft'], chat);
    }
    const second = await servers.start(staff('second', byChat));
    await soon(first.app.stop());
    await waitUntil(async () => {
      for (const chat of ['slow', 'quick']) {
        expect(await recordOf(servers, chat)).toMatchObject({ epoch: 2, abandoned: false });
        expect(await servers.log(chat)).toContain('run.recovered');
      }
    });
    await servers.start(staff('third'));
    const stopped = second.app.stop();
    expect(await timeOf(() => untilOverIn(servers, 'quick'))).toBeLessThan(SOON);
    expect(await recordOf(servers, 'slow')).toMatchObject({ epoch: 2, abandoned: false });
    await soon(stopped);
    await untilOverIn(servers, 'slow');
    for (const chat of ['quick', 'slow']) {
      expect(await recordOf(servers, chat)).toMatchObject({ epoch: 3, crashes: 0 });
    }
  });

  it('does so when it only began while the others were left', async () => {
    const { servers, old } = await atWorkIn(['slow']);
    // It has its place in the store by the time that the app stops, and nobody here knows that yet.
    const began = old.app.start(Go.make({}), { contextId: 'quick', runId: 'quick' });
    const stopped = old.app.stop();
    await soon(began.catch(() => {}));
    expect(await timeOf(() => untilOverIn(servers, 'quick'))).toBeLessThan(SOON);
    await soon(stopped);
    expect((await servers.log('quick')).at(-1)).toBe('run.completed');
  });
});

describe('each run by itself', () => {
  it('is given up when it is over here and its trace is sent, and not before', async () => {
    const steps: string[] = [];
    const store = createInMemoryNetworkStore({ durable: true });
    const slowly = () => new Promise<void>((resolve) => setTimeout(resolve, 300));
    let ended: string[] = [];
    const networkTracer: NetworkTracer = {
      ...noopNetworkTracer,
      onRunEnd: async ({ runId }) => {
        await slowly();
        steps.push(`${runId} ended`);
        ended.push(runId);
      },
      flush: async () => {
        const sent = ended;
        ended = [];
        await slowly();
        steps.push(...sent.map((runId) => `${runId} sent`));
      },
    };
    const { servers, old } = await atWorkIn(
      ['slow', 'quick'],
      { networkTracer },
      deployment(watched(store, steps)),
    );
    steps.length = 0;
    await soon(old.app.stop());
    expect(steps.filter((step) => !step.startsWith('runs.release'))).toHaveLength(4);
    for (const chat of ['quick', 'slow']) {
      expect(steps.filter((step) => step.includes(chat))).toEqual([
        `${chat} ended`,
        `${chat} sent`,
        `runs.releaseRun ${chat}`,
      ]);
    }
    expect(steps.indexOf('runs.releaseRun quick')).toBeLessThan(steps.indexOf('slow ended'));
    // Nothing is left that would have to be given up together.
    expect(steps).not.toContain('runs.release');
    for (const chat of ['quick', 'slow']) await untilOverIn(servers, chat);
  });

  it('is not given up while one of its agents is at work here', async () => {
    const { servers, old } = await atWorkIn(['slow', 'quick']);
    const stopped = old.app.stop();
    await wait(4.9 * SECOND);
    expect(await recordOf(servers, 'slow')).toMatchObject({ epoch: 1, abandoned: false });
    expect(await servers.log('slow')).toEqual(['go', 'draft']);
    await soon(stopped);
    await untilOverIn(servers, 'slow');
    await expectWhole(servers, 'slow');
  });
});

const Part = AgentNetworkEvent.of('part', S.Struct({}));
const Found = AgentNetworkEvent.of('found', S.Struct({ by: S.String }));

/** A chat whose agent waits for a run in another conversation, `part of <chat>`. */
const seekers = (by: string, seek: (context: Context) => Promise<unknown> = async () => {}) => [
  Agent.of('asker')
    .listensTo([Go])
    .emits([Part, Done])
    .logic(async (context) => {
      const { run, emit } = context;
      await run(Part.make({}), { until: Found, contextId: `part of ${chatOf(context as never)}` });
      emit(Done.make({ by }));
    }),
  Agent.of('seeker')
    .listensTo([Part])
    .emits([Found])
    .logic(async (context) => {
      await seek(context as never);
      context.emit(Found.make({ by }));
    }),
];

describe('the runs that were begun in it', () => {
  it('go with it, as soon as the last of them is ready', async () => {
    const servers = deployment();
    const seek = (context: Context): Promise<unknown> =>
      chatOf(context) === 'part of slow' ? stubborn() : untilAborted(context);
    const old = await servers.start(seekers('old', seek));
    for (const chat of ['slow', 'quick']) {
      await old.app.start(Go.make({}), { contextId: chat, runId: chat });
      await untilLogged(servers, ['part'], `part of ${chat}`);
    }
    await servers.start(seekers('new'));
    const stopped = old.app.stop();
    expect(await timeOf(() => untilOverIn(servers, 'quick'))).toBeLessThan(SOON);
    // The agent that waits is through at once. The run that it waits for is not.
    await wait(4.9 * SECOND - SOON);
    expect(await recordOf(servers, 'slow')).toMatchObject({ epoch: 1, abandoned: false });
    await soon(stopped);
    await untilOverIn(servers, 'slow');
    for (const chat of ['quick', 'slow']) {
      expect(await servers.log(`part of ${chat}`)).toEqual([
        'part',
        'run.recovered',
        'found',
        'run.completed',
      ]);
      expect((await servers.log(chat)).filter((name) => name === 'done')).toHaveLength(1);
      expect((await servers.log(chat)).at(-1)).toBe('run.completed');
    }
    expect(old.error).not.toHaveBeenCalled();
  });
});
describe('a store that has trouble with that', () => {
  /** `store` as the process that stops reaches it. */
  const oldWith = async (
    conduct: Parameters<typeof connectionTo>[1],
    options: ProcessOptions = {},
  ) => {
    const store = createInMemoryNetworkStore({ durable: true });
    const old = await deployment(connectionTo(store, conduct)).start(staff('old', byChat), options);
    const servers = deployment(store);
    for (const chat of ['slow', 'quick']) {
      await old.app.start(Go.make({}), { contextId: chat, runId: chat });
      await untilLogged(servers, ['go', 'draft'], chat);
    }
    await servers.start(staff('new'));
    return { servers, old };
  };
  const never = new Promise<never>(() => {});

  it.each<[string, number, <A>(goOn: () => Promise<A>) => Promise<A>]>([
    [
      'is slow',
      SOON + SECOND,
      (goOn) => new Promise((resolve) => setTimeout(resolve, SECOND)).then(goOn),
    ],
    ['has done it, and the answer is lost', SOON, (goOn) => goOn().then(() => never)],
    ['does not answer', 10 * SECOND, () => never],
    ['refuses', 8 * SECOND, () => Promise.reject(new Error('not now'))],
  ])('%s: every run goes on, once', async (_, within, how) => {
    const { servers, old } = await oldWith((name, goOn) =>
      name === 'runs.releaseRun' ? how(goOn) : goOn(),
    );
    let isStopped = false;
    const stopped = timeOf(() => old.app.stop()).then((took) => {
      isStopped = true;
      return took;
    });
    expect(await timeOf(() => untilOverIn(servers, 'quick'))).toBeLessThan(within);
    await waitUntil(() => expect(isStopped).toBe(true));
    expect(await stopped).toBeLessThanOrEqual(10 * SECOND);
    await untilOverIn(servers, 'slow');
    for (const chat of ['quick', 'slow']) await expectWhole(servers, chat);
  });

  it('is told of once, however many runs that is about', async () => {
    const { servers, old } = await oldWith((name, goOn) =>
      name === 'runs.releaseRun' ? Promise.reject(new Error('not now')) : goOn(),
    );
    await soon(old.app.stop());
    expect(old.error.mock.calls).toEqual([
      [
        '[m4trix] could not leave run quick to others alone. It goes with the last one that this ' +
          'process still has:',
        new Error('not now'),
      ],
    ]);
    for (const chat of ['quick', 'slow']) await untilOverIn(servers, chat);
  });

  it('gives all of them up together when it cannot do that for one', async () => {
    const calls: string[] = [];
    const { runs, ...store } = createInMemoryNetworkStore({ durable: true });
    const { releaseRun: _, ...ledger } = runs as RunLedger;
    const { servers, old } = await atWorkIn(
      ['slow', 'quick'],
      {},
      deployment(watched({ ...store, runs: ledger }, calls)),
    );
    const stopped = old.app.stop();
    await wait(4.9 * SECOND);
    expect(await recordOf(servers, 'quick')).toMatchObject({ epoch: 1, abandoned: false });
    await soon(stopped);
    expect(calls).toEqual(['runs.release']);
    for (const chat of ['quick', 'slow']) {
      await untilOverIn(servers, chat);
      await expectWhole(servers, chat);
    }
    expect(old.error).not.toHaveBeenCalled();
  });

  it('is not the only one: with a tracer that never answers the runs go on as well', async () => {
    const { servers, old } = await atWorkIn(['slow', 'quick'], {
      networkTracer: { ...noopNetworkTracer, onRunEnd: () => never, flush: () => never },
    });
    expect(await timeOf(() => old.app.stop())).toBeLessThan(8 * SECOND);
    for (const chat of ['quick', 'slow']) {
      await untilOverIn(servers, chat);
      await expectWhole(servers, chat);
    }
  });
});

describe('who reads a run in the process that stops', () => {
  /** A page on the chat: with `isOfAll` it follows the conversation, else it begins the run, or comes back. */
  const pageOf = (
    { app }: Pick<Awaited<ReturnType<Deployment['start']>>, 'app'>,
    chat: string,
    { isOfAll, last }: { readonly isOfAll: boolean; readonly last?: string },
  ): Page => {
    const endpoint = FetchEndpoint.from(app.expose(registerSSEStream({ triggerEvents: [Go] })), {
      requestToContextId: () => chat,
      requestToRunId: () => chat,
    });
    const headers = {
      'content-type': 'application/json',
      ...(last !== undefined && { 'last-event-id': last }),
    };
    return isOfAll
      ? openPage(endpoint.conversationHandler(), new Request('http://test/', { headers }))
      : openPage(
          endpoint.handler(),
          new Request('http://test/', { method: 'POST', headers, body: '{}' }),
        );
  };

  it.each([
    ['the run', false],
    ['the conversation', true],
  ])('is sent to the next one as soon as it is there: a stream of %s', async (_, isOfAll) => {
    const servers = deployment();
    const old = await servers.start(staff('old', byChat));
    const next = await servers.start(staff('new', () => wait(20 * SECOND)));
    if (isOfAll) {
      for (const chat of ['slow', 'quick']) {
        await old.app.start(Go.make({}), { contextId: chat, runId: chat });
        await untilLogged(servers, ['go', 'draft'], chat);
      }
    }
    const [slow, quick] = [pageOf(old, 'slow', { isOfAll }), pageOf(old, 'quick', { isOfAll })];
    for (const chat of ['slow', 'quick']) await untilLogged(servers, ['go', 'draft'], chat);
    await wait(100);
    const ends: string[] = [];
    void slow.done.then(() => ends.push('slow'));
    void quick.done.then(() => ends.push('quick'));

    const stopped = old.app.stop();
    await wait(SECOND);
    expect(ends).toEqual(['quick']);
    // It is another one's by then, or free to be.
    expect(await recordOf(servers, 'quick')).not.toMatchObject({ epoch: 1, abandoned: false });
    // Who comes back to the one that stops is not sent away again and again.
    const again = pageOf(old, 'quick', { isOfAll, last: quick.lastEventId() });
    let isAgainOver = false;
    void again.done.then(() => {
      isAgainOver = true;
    });
    await wait(SECOND);
    expect(isAgainOver).toBe(false);
    await soon(stopped);
    await soon(Promise.all([slow.done, again.done]));

    const back = pageOf(next, 'quick', {
      isOfAll,
      last: again.lastEventId() ?? quick.lastEventId(),
    });
    await waitUntil(() => expect(back.names().at(-1)).toBe('m4trix:run.completed'));
    back.leave();
    // Nothing is missing, and nothing comes twice.
    const seen = [quick, again, back].flatMap((page) => page.names());
    expect(seen.slice(seen.indexOf('m4trix:run.recovered'))).toEqual([
      'm4trix:run.recovered',
      'done',
      'm4trix:run.completed',
    ]);
    expect(seen.slice(0, -3)).toEqual(isOfAll ? [] : ['go', 'draft']);
  });
});
