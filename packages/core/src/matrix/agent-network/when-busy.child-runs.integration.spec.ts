import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { Envelope } from './envelope.js';
import { ConversationBusyError } from './run-errors.js';
import { type ChildEndedPayload, RunLifecycleEvent } from './run-lifecycle.js';
import type { ChildRunOptions, RunFn, StartFn } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import {
  areTalksShared,
  collect,
  createTalk,
  names,
  Said,
  Say,
  say,
} from './when-busy.spec-helper.js';

const Go = AgentNetworkEvent.of('go', S.Struct({ task: S.String }));
const Done = AgentNetworkEvent.of('done', S.Struct({}));
const go = (task: string) => Go.make({ task });

type Emitted = ReturnType<typeof say> | ReturnType<typeof go>;
type Task = (ctx: { run: RunFn<Emitted>; start: StartFn<Emitted> }) => Promise<unknown>;

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** The talk, with an agent that does the task its `go` names. */
const open = async (
  tasks: Record<string, Task>,
  options: Pick<NonNullable<Parameters<typeof createTalk>[0]>, 'beforeAppend'> = {},
) => {
  const lead = Agent.of('lead')
    .listensTo([Go])
    .emits([Go, Say, Done])
    .logic(async ({ triggerEvent, run, start, emit }) => {
      await tasks[triggerEvent.payload.task]?.({ run, start });
      emit(Done.make({}));
    });
  const talk = createTalk({ ...options, agents: [lead] });
  const app = await talk.startApp();
  apps.push(app);
  return { ...talk, app };
};

const saying = (text: string, options: ChildRunOptions = {}) =>
  [say(text), { ...options, until: Said }] as const;

/** What a run says of the ones begun in it. */
const childrenIn = (events: readonly Envelope[]) =>
  events
    .filter(({ name }) => name.startsWith('m4trix:child.'))
    .map(({ name, payload }) => {
      const { runId, status } = payload as ChildEndedPayload;
      return { name, runId, ...(status && { status }) };
    });

describe('a run begun in the conversation of a run it is in', () => {
  test.each([
    'queue',
    'reject',
    'interrupt',
    'parallel',
  ] as const)('never waits for that, whatever whenBusy says (%s)', async (whenBusy) => {
    const inOwn = { contextId: 'a', whenBusy };
    const talk = await open({
      outer: ({ run }) => run(go('inner'), { ...inOwn, contextId: 'b', until: Done }),
      // One level down: that of the outermost run, and of its own.
      inner: async ({ run }) => {
        expect(await run(...saying('1', inOwn))).toEqual({ text: '1' });
        expect(await run(...saying('2', { ...inOwn, contextId: 'b' }))).toEqual({ text: '2' });
      },
    });
    talk.releaseAll();
    expect(await talk.app.run(go('outer'), { contextId: 'a', until: Done })).toEqual({});
    expect(talk.heard).toEqual(['1', '2']);
    await talk.expectNothingLeft();
  });

  test('does not have the place: it is the outer run that others wait for', async () => {
    const talk = await open({ outer: ({ run }) => run(...saying('inner', { contextId: 'a' })) });
    const first = await talk.app.start(go('outer'), { contextId: 'a' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['inner']));
    const second = await talk.app.start(say('next'), { contextId: 'a' });
    await expect(
      talk.app.start(say('no'), { contextId: 'a', whenBusy: 'reject' }),
    ).rejects.toMatchObject({ runId: first.runId });
    talk.releaseAll();
    await second.outcome();
    expect(talk.heard).toEqual(['inner', 'next']);
    const order = talk.stored.map(({ name, meta }) => [name, meta.runId]);
    const end = order.findIndex(([name, runId]) => {
      return name === RunLifecycleEvent.completed && runId === first.runId;
    });
    expect(order.findIndex(([, runId]) => runId === second.runId)).toBeGreaterThan(end);
  });
});

describe('a run begun in another conversation', () => {
  test('waits for the run that goes on there', async () => {
    const talk = await open({ outer: ({ run }) => run(...saying('child', { contextId: 'b' })) });
    const other = await talk.app.start(say('other'), { contextId: 'b' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['other']));
    const outer = await talk.app.start(go('outer'), { contextId: 'a' });
    const all = collect(outer.events({ children: true }));
    const own = collect(outer.events());
    // It is there, and waits.
    await vi.waitFor(async () => {
      expect(names(talk.stored)).toContain(RunLifecycleEvent.childStarted);
    });
    expect(talk.heard).toEqual(['other']);
    talk.release('child');
    talk.release('other');
    await other.outcome();
    expect(await outer.outcome()).toMatchObject({ status: 'completed' });
    // Who reads the events of the children too sees that it waits.
    expect(names(await all)).toEqual([
      'go',
      'm4trix:child.started',
      'm4trix:run.queued',
      'say',
      'said',
      'm4trix:run.completed',
      'm4trix:child.ended',
      'done',
      'm4trix:run.completed',
    ]);
    expect(names(await own)).not.toContain('m4trix:run.queued');
    await talk.expectNothingLeft();
  });

  // It is for the plane of the run that waits.
  test.skipIf(areTalksShared())(
    'is said to wait once to who follows that conversation, whenever that began',
    async () => {
      let letGo = (): void => {};
      const isWritten = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const talk = await open(
        { outer: ({ run }) => run(...saying('child', { contextId: 'b' })) },
        {
          beforeAppend: ({ name }) =>
            name === RunLifecycleEvent.childStarted ? isWritten : undefined,
        },
      );
      const other = await talk.app.start(say('other'), { contextId: 'b' });
      await talk.app.start(go('outer'), { contextId: 'a' });
      await vi.waitFor(async () => {
        expect(await talk.network.getRunPlaces().inspect()).toEqual({ open: 2, inLine: 1 });
      });
      // It waits, but its parent has not said that there is such a run.
      const events = talk.app.events({ contextId: 'b' })[Symbol.asyncIterator]();
      const first = events.next();
      expect((await first).value).toMatchObject({ name: RunLifecycleEvent.queued });
      letGo();
      talk.releaseAll();
      await other.outcome();
      const seen: string[] = [];
      while (seen.at(-1) !== RunLifecycleEvent.completed || seen.length < 5) {
        seen.push((await events.next()).value?.name ?? '');
      }
      expect(seen).toEqual(['said', 'm4trix:run.completed', 'say', 'said', 'm4trix:run.completed']);
      await events.return?.();
    },
  );

  test('two of one run at once take turns there', async () => {
    const talk = await open({
      outer: ({ run }) =>
        Promise.all(['1', '2', '3'].map((text) => run(...saying(text, { contextId: 'b' })))),
    });
    talk.releaseAll();
    await talk.app.run(go('outer'), { contextId: 'a', until: Done });
    expect(talk.heard).toEqual(['1', '2', '3']);
    const there = talk.stored.filter(({ meta }) => meta.contextId === 'b');
    expect(names(there)).toEqual(
      ['1', '2', '3'].flatMap(() => ['say', 'said', 'm4trix:run.completed']),
    );
    await talk.expectNothingLeft();
  });

  test("ctx.run rejects with 'reject', and the agent may go on", async () => {
    const refusals: unknown[] = [];
    const rejecting = { contextId: 'b', whenBusy: 'reject' } as const;
    const talk = await open({
      outer: async ({ run, start }) => {
        refusals.push(await run(...saying('1', rejecting)).catch((error) => error));
        refusals.push(await start(say('2'), rejecting).catch((error) => error));
      },
    });
    const other = await talk.app.start(say('other'), { contextId: 'b' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['other']));
    const outer = await talk.app.start(go('outer'), { contextId: 'a' });
    expect(await outer.outcome()).toMatchObject({ status: 'completed' });
    expect(refusals).toHaveLength(2);
    for (const refusal of refusals) {
      expect(refusal).toBeInstanceOf(ConversationBusyError);
      expect(refusal).toMatchObject({ contextId: 'b', runId: other.runId });
    }
    // There was no such run: its parent says nothing of one.
    expect(names(await collect(outer.events()))).toEqual(['go', 'done', 'm4trix:run.completed']);
    talk.releaseAll();
    await other.outcome();
    await talk.expectNothingLeft();
  });

  test("with 'interrupt' it ends the run that goes on there", async () => {
    const talk = await open({
      outer: ({ run }) => run(...saying('child', { contextId: 'b', whenBusy: 'interrupt' })),
    });
    const other = await talk.app.start(say('other'), { contextId: 'b' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['other']));
    talk.release('child');
    await talk.app.run(go('outer'), { contextId: 'a', until: Done });
    expect(await other.outcome()).toMatchObject({ payload: { reason: 'interrupted' } });
    await talk.expectNothingLeft();
  });

  test('ends with the run it was begun in, also while it waits', async () => {
    const talk = await open({ outer: ({ run }) => run(...saying('child', { contextId: 'b' })) });
    const other = await talk.app.start(say('other'), { contextId: 'b' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['other']));
    const outer = await talk.app.start(go('outer'), { contextId: 'a' });
    await vi.waitFor(() => expect(names(talk.stored)).toContain('m4trix:child.started'));
    await outer.cancel();

    const said = childrenIn(await collect(outer.events()));
    const [{ runId } = { runId: '' }] = said;
    expect(said).toEqual([
      { name: 'm4trix:child.started', runId },
      { name: 'm4trix:child.ended', runId, status: 'cancelled' },
    ]);
    // It never began: that pair is all there is of it.
    expect(talk.runsStored()).not.toContain(runId);
    expect(talk.traced.begun).not.toContain(runId);
    talk.releaseAll();
    await other.outcome();
    expect(talk.heard).toEqual(['other']);
    await talk.expectNothingLeft();
  });

  test('ctx.start resolves while it waits; the parent hears of its end', async () => {
    const told: string[] = [];
    let child: string | undefined;
    const listener = Agent.of('listener')
      .listensTo([ChildRunEnded])
      .logic(async ({ triggerEvent }) => {
        told.push(triggerEvent.payload.runId);
      });
    const starter = Agent.of('starter')
      .listensTo([Go])
      .emits([Say])
      .logic(async ({ start }) => {
        child = (await start(say('child'), { contextId: 'b', until: Said })).runId;
      });
    const talk = createTalk({ agents: [listener, starter] });
    const app = await talk.startApp();
    apps.push(app);
    const other = await app.start(say('other'), { contextId: 'b' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['other']));
    const outer = await app.start(go('any'), { contextId: 'a' });
    await vi.waitFor(() => expect(child).toBeDefined());
    expect(talk.heard).toEqual(['other']);
    talk.releaseAll();
    await other.outcome();
    expect(await outer.outcome()).toMatchObject({ status: 'completed' });
    expect(told).toEqual([child]);
  });
});

describe('a wait that would never end', () => {
  // No process sees the runs of both: they end by their `maxDuration`.
  test.skipIf(areTalksShared())(
    'is refused at once: two runs that each begin one in the conversation of the other',
    async () => {
      const results: Array<PromiseSettledResult<unknown>> = [];
      const met: Array<() => void> = [];
      /** Both are at work before either begins its run. */
      const meet = () =>
        new Promise<void>((resolve) => {
          met.push(resolve);
          if (met.length === 2) for (const go of met) go();
        });
      const into =
        (contextId: string): Task =>
        async ({ run }) => {
          await meet();
          results.push(...(await Promise.allSettled([run(...saying('child', { contextId }))])));
        };
      const talk = await open({ one: into('b'), two: into('a') });
      talk.releaseAll();
      const one = await talk.app.start(go('one'), { contextId: 'a' });
      const two = await talk.app.start(go('two'), { contextId: 'b' });
      expect(await one.outcome()).toMatchObject({ status: 'completed' });
      expect(await two.outcome()).toMatchObject({ status: 'completed' });

      // The second one closes the circle. Without it the first one gets its place.
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      const { reason } = results.find(
        ({ status }) => status === 'rejected',
      ) as PromiseRejectedResult;
      expect(reason).toBeInstanceOf(ConversationBusyError);
      expect(reason.message).toContain(
        'that waits for a run this one is begun in, so they could wait for each other forever',
      );
      await talk.expectNothingLeft();
    },
  );

  test("with 'interrupt' too, and nobody is cancelled for it", async () => {
    const refusals: unknown[] = [];
    const talk = await open({
      one: ({ run }) => run(...saying('child', { contextId: 'b' })),
      two: async ({ run }) => {
        const options = { contextId: 'a', whenBusy: 'interrupt' } as const;
        refusals.push(await run(...saying('no', options)).catch((error) => error));
      },
    });
    // `two` has the conversation "b", and begins its run once `one` waits for that.
    const holding = await talk.app.start(say('before'), { contextId: 'b' });
    const two = await talk.app.start(go('two'), { contextId: 'b' });
    await vi.waitFor(() => expect(talk.heard).toEqual(['before']));
    const one = await talk.app.start(go('one'), { contextId: 'a' });
    await vi.waitFor(() => expect(names(talk.stored)).toContain('m4trix:child.started'));
    talk.releaseAll();
    await holding.outcome();
    expect(await two.outcome()).toMatchObject({ status: 'completed' });
    expect(await one.outcome()).toMatchObject({ status: 'completed' });
    expect(refusals).toEqual([expect.any(ConversationBusyError)]);
    expect(talk.heard).toEqual(['before', 'child']);
    await talk.expectNothingLeft();
  });

  // The same.
  test.skipIf(areTalksShared())('also over a run that waits itself', async () => {
    const refusals: unknown[] = [];
    let begin = (): void => {};
    const begun = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const talk = await open({
      // In "a"; its child is to wait in "b" behind `middle`, whose own is to wait for "a".
      outer: async ({ run }) => {
        await begun;
        refusals.push(await run(...saying('no', { contextId: 'b' })).catch((error) => error));
      },
      middle: ({ run }) => run(...saying('middle child', { contextId: 'a' })),
    });
    const outer = await talk.app.start(go('outer'), { contextId: 'a' });
    const middle = await talk.app.start(go('middle'), { contextId: 'b' });
    await vi.waitFor(() => expect(names(talk.stored)).toContain('m4trix:child.started'));
    talk.releaseAll();
    begin();
    expect(await outer.outcome()).toMatchObject({ status: 'completed' });
    expect(await middle.outcome()).toMatchObject({ status: 'completed' });
    expect(refusals).toEqual([expect.any(ConversationBusyError)]);
    expect(talk.heard).toEqual(['middle child']);
    await talk.expectNothingLeft();
  });

  test('app.run in an agent is not seen as one: it ends at its maxDuration', async () => {
    const errors: unknown[] = [];
    let app: RunningNetwork | undefined;
    const talk = await open({
      outer: async () => {
        const own = { contextId: 'a', maxDuration: 200, until: Said } as const;
        errors.push(await app?.run(say('own'), own).catch((error) => error));
      },
    });
    app = talk.app;
    const outer = await app.start(go('outer'), { contextId: 'a', maxDuration: 60 });
    expect(await outer.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'max-duration' } },
    });
    talk.releaseAll();
    await talk.expectNothingLeft();
  });
});
