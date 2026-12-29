import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent, type AgentContext } from '../agent.js';
import { Tool } from '../tool.js';
import { ToolExecutionError, ToolTimeoutError } from '../tool-errors.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { EmitValidationError } from '../validation.js';
import { AgentNetwork, type AgentNetworkSetupOptions, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { childContextPrefix, toolCallOfContext } from './child-context.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './event-plane.js';
import { storeKeyOf } from './history.js';
import { NoListenerError, RunEndedError, RunIdInUseError } from './run-errors.js';
import {
  AgentAbortedError,
  type ChildEndedPayload,
  isRunEndEnvelope,
  RunLifecycleEvent,
  type SerializedRunError,
} from './run-lifecycle.js';
import type { RunHandle } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import type { AgentNetworkStoreKey } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const Go = AgentNetworkEvent.of('go', S.Struct({ n: S.Number }));
const Done = AgentNetworkEvent.of('done', S.Struct({ result: S.String }));
const Research = AgentNetworkEvent.of('research', S.Struct({ topic: S.String }));
const Report = AgentNetworkEvent.of('report', S.Struct({ text: S.String, on: S.Date }));
const Dropped = AgentNetworkEvent.of('dropped', S.Struct({ why: S.String }));
const Nested = AgentNetworkEvent.of('nested', S.Struct({ level: S.Number }));

const on = new Date('2026-01-01T00:00:00.000Z');

type LeadContext = Pick<
  AgentContext<
    unknown,
    { name: 'go'; meta: Envelope['meta']; payload: { readonly n: number } },
    ReturnType<typeof Research.make> | ReturnType<typeof Done.make>
  >,
  'run' | 'start' | 'ask' | 'emit' | 'signal' | 'triggerEvent' | 'history' | 'reportUsage'
>;

/** Runs `logic` in answer to `go`, and reports what it returns with `done`. */
const lead = (logic: (ctx: LeadContext) => Promise<string>) =>
  Agent.of('lead')
    .listensTo([Go])
    .emits([Research, Done])
    .logic(async (ctx) => ctx.emit(Done.make({ result: await logic(ctx) })));

const researcher = Agent.of('researcher').listensTo([Research]).emits([Report, Dropped]);
type ResearchLogic = Parameters<typeof researcher.logic>[0];

/** Reports on its topic. */
const research: ResearchLogic = async ({ triggerEvent, emit }) =>
  emit(Report.make({ text: `about ${triggerEvent.payload.topic}`, on }));

/** Goes on until its run ends. */
const untilAborted = ({ signal }: { signal: AbortSignal }) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener('abort', () => resolve());
  });

function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** `setImmediate` is Effect's: its fibers run as the faked clock is advanced. */
const CLOCK: NonNullable<Parameters<typeof vi.useFakeTimers>[0]>['toFake'] = [
  'setTimeout',
  'clearTimeout',
  'setImmediate',
  'clearImmediate',
];

type AnyBuilder = AnyAgent | { produce: () => AnyAgent };
const networkOf = (agents: AnyBuilder[], options?: AgentNetworkSetupOptions) =>
  AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
  }, options);

const errorOf = (failing: Promise<unknown>): Promise<unknown> =>
  failing.then(
    () => 'nothing thrown',
    (error: unknown) => error,
  );

const eventsOf = async (run: RunHandle, options?: { children?: boolean }): Promise<Envelope[]> => {
  const events: Envelope[] = [];
  for await (const event of run.events(options)) events.push(event);
  return events;
};
const namesOf = (events: readonly Envelope[]) => events.map(({ name }) => name);
const endOf = (events: readonly Envelope[]) => events.at(-1)?.payload as Record<string, unknown>;

const NOTHING_LEFT = {
  activeRuns: 0,
  mailboxes: 0,
  outboxes: 0,
  pendingEvents: 0,
  childRuns: 0,
};

/** The apps of a test: all stopped at its end, with nothing left of their runs. */
const apps: RunningNetwork[] = [];
const start = async (agents: AnyBuilder[], options?: AgentNetworkSetupOptions) => {
  const app = await networkOf(agents, options).start();
  apps.push(app);
  return app;
};
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.stop();
    expect(inspectEventPlane(app.plane)).toMatchObject(NOTHING_LEFT);
  }
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** Runs `go` to its end: what it published, and how it ended. */
async function go(
  app: RunningNetwork,
  options?: { runId?: string; contextId?: string; children?: boolean },
) {
  const { children, ...startOptions } = options ?? {};
  const run = await app.start(Go.make({ n: 0 }), { ...startOptions, until: Done });
  const events = await eventsOf(run, { children });
  const done = events.find(({ name }) => name === 'done')?.payload as { result: string };
  return { run, events, names: namesOf(events), result: done?.result, end: endOf(events) };
}

describe('ctx.run', () => {
  test('runs an event as a run of its own and resolves with its answer', async () => {
    let child: Envelope['meta'] | undefined;
    const app = await start([
      lead(async ({ run }) => {
        const report = await run(Research.make({ topic: 'bees' }), { until: Report });

        expectTypeOf(report).toEqualTypeOf<{ readonly text: string; readonly on: Date }>();
        expect(report).toEqual({ text: 'about bees', on });
        return report.text;
      }),
      researcher.logic(async (ctx) => {
        child = ctx.triggerEvent.meta;
        await research(ctx);
      }),
    ]);
    const { result, events, names } = await go(app, { runId: 'top' });

    expect(result).toBe('about bees');
    expect(child).toMatchObject({ parentRunId: 'top', agentId: 'lead', depth: 1 });
    expect(child?.causationId).toBe(events[0]?.meta.eventId);
    expect(child?.runId).not.toBe('top');
    expect(child?.contextId).not.toBe(events[0]?.meta.contextId);
    // The run itself sees that it began and ended, not what happened in it.
    expect(names).toEqual([
      'go',
      'm4trix:child.started',
      'm4trix:child.ended',
      'done',
      'm4trix:run.completed',
    ]);
    const started = {
      runId: child?.runId,
      contextId: child?.contextId,
      event: 'research',
      agentId: 'lead',
    };
    expect(events[1]?.payload).toEqual(started);
    expect(events[2]?.payload).toEqual({
      ...started,
      status: 'completed',
      // Which event it was, no more: what is in it stays where it was published.
      result: { name: 'report', meta: { eventId: expect.any(String) } },
    });
    expect(events.every(({ meta }) => meta.parentRunId === undefined)).toBe(true);
  });

  test('several events to wait for: the first of them, narrowed by its name', async () => {
    const app = await start([
      lead(async ({ run }) => {
        const answer = await run(Research.make({ topic: 'x' }), { until: [Report, Dropped] });

        expectTypeOf(answer.name).toEqualTypeOf<'report' | 'dropped'>();
        if (answer.name === 'report') {
          expectTypeOf(answer.payload.on).toEqualTypeOf<Date>();
          return 'a report';
        }
        expectTypeOf(answer.payload.why).toEqualTypeOf<string>();
        return `${answer.meta.agentId}: ${answer.payload.why}`;
      }),
      researcher.logic(async ({ emit }) => emit(Dropped.make({ why: 'boring' }))),
    ]);

    expect((await go(app)).result).toBe('researcher: boring');
  });

  test('two at once are two conversations; a contextId goes on with an earlier one', async () => {
    const seen: string[][] = [];
    const app = await start([
      lead(async ({ run, history }) => {
        const talks = ['a', 'b'];
        const ask = (topic: string, contextId: string) =>
          run(Research.make({ topic }), { until: Report, contextId });
        await Promise.all(talks.map((talk) => ask(`${talk}1`, `talk-${talk}`)));
        await ask('a2', 'talk-a');
        return (await history.context()).events.map(({ name }) => name).join();
      }),
      researcher.logic(async (ctx) => {
        const { events } = await ctx.history.context();
        seen.push(
          events
            .filter(({ name }) => name === 'research')
            .map(({ payload }) => (payload as { topic: string }).topic),
        );
        await research(ctx);
      }),
    ]);
    const { result } = await go(app);

    expect(seen.map((topics) => topics.join()).sort()).toEqual(['a1', 'a1,a2', 'b1']);
    // And the parent's says of them that they were there, no more.
    const names = result.split(',');
    expect(names.sort()).toEqual([
      'go',
      ...Array(3).fill('m4trix:child.ended'),
      ...Array(3).fill('m4trix:child.started'),
    ]);
  });

  test('without a contextId its conversation belongs to that of the run it is begun in', async () => {
    const contexts: string[] = [];
    const dig = Tool.of({ name: 'dig', description: 'Digs' })
      .emits([Nested])
      .define(async ({ run, start }) => {
        await run(Nested.make({ level: 1 }), { until: Report });
        contexts.push((await start(Nested.make({ level: 2 }), { until: Report })).contextId);
      });
    const app = await start([
      lead(async ({ run }) => {
        const until = Report;
        // Nothing to say about it is no other way to say something.
        await run(Research.make({ topic: 'x' }), { until, contextId: undefined });
        return (await run(Research.make({ topic: 'x' }), { until, contextId: 'its own' })).text;
      }),
      researcher.tools([dig]).logic(async (ctx) => {
        contexts.push(ctx.triggerEvent.meta.contextId);
        await ctx.tools.get(dig).execute({}, { toolCallId: 'call/1' });
        ctx.emit(Report.make({ text: 'dug', on }));
      }),
      Agent.of('digger')
        .listensTo([Nested])
        .emits([Report])
        .logic(async ({ triggerEvent, emit }) => {
          if (triggerEvent.payload.level === 1) contexts.push(triggerEvent.meta.contextId);
          emit(Report.make({ text: 'deep', on }));
        }),
    ]);
    await go(app, { contextId: 'chat' });

    // That of the outermost run, however deep it is begun; and it names the tool call.
    const calls = contexts.map((id) => [id.split('/m4trix:child/')[0], toolCallOfContext(id)]);
    expect(calls).toEqual([
      ['chat', undefined],
      ['chat', 'call/1'],
      ['chat', 'call/1'],
      ['its own', undefined],
      ['its own', 'call/1'],
      ['its own', 'call/1'],
    ]);
    expect(contexts[0]?.startsWith(childContextPrefix('chat'))).toBe(true);
    expect(new Set(contexts).size).toBe(6);
  });

  test('a child that ends without the answer rejects with RunEndedError, which says why', async () => {
    let error: unknown;
    const agents = [
      lead(async ({ run }) => {
        error = await errorOf(run(Research.make({ topic: 'x' }), { until: Report }));
        return 'did without';
      }),
      researcher.logic(async () => {
        throw new Error('library closed');
      }),
    ];
    const { result, events } = await go(await start(agents));

    expect(error).toBeInstanceOf(RunEndedError);
    expect(error).toMatchObject({
      outcome: { status: 'failed', payload: { agentId: 'researcher' } },
      cause: new Error('library closed'),
    });
    expect(result).toBe('did without');
    expect(events.find(({ name }) => name === 'm4trix:child.ended')?.payload).toMatchObject({
      status: 'failed',
      error: { name: 'Error', message: 'library closed', kind: 'agent-error' },
    });
  });

  test('the event has to be one of the emits: a type error, and an invalid emit', async () => {
    const Other = AgentNetworkEvent.of('other', S.Struct({}));
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Research])
        .logic(async ({ triggerEvent, run, start }) => {
          const { n } = triggerEvent.payload;
          // The invocation fails with it, caught or not.
          // @ts-expect-error - "other" is not among the agent's emits
          if (n === 0) await run(Other.make({}), { until: Report }).catch(() => {});
          // @ts-expect-error - "other" is not among the agent's emits
          if (n === 1) await start(Other.make({})).catch(() => {});
          // @ts-expect-error - a topic is a string
          if (n === 2) await start({ name: 'research', payload: { topic: 1 } }).catch(() => {});
          // @ts-expect-error - says what to wait for
          const waitForNothing = () => run(Research.make({ topic: 'x' }), {});
          expect(waitForNothing).toBeTypeOf('function');
          // @ts-expect-error - a child acts for whom its parent acts for
          const other = () => start(Research.make({ topic: 'x' }), { principal: { id: 'eve' } });
          expect(other).toBeTypeOf('function');
        }),
      researcher.logic(research),
    ]);

    for (const [n, event] of ['other', 'other', 'research'].entries()) {
      const run = await app.start(Go.make({ n }));
      expect((await run.outcome()).payload).toMatchObject({
        agentId: 'lead',
        error: { kind: 'invalid-emit', event },
      });
      expect(namesOf(await eventsOf(run))).toEqual(['go', 'm4trix:run.failed']);
    }
  });

  test.each([
    'run',
    'start',
  ] as const)('ctx.%s of an event no agent listens to rejects at once, as app.start does', async (method) => {
    let error: unknown;
    const app = await start([
      lead(async ({ run, start }) => {
        const research = Research.make({ topic: 'x' });
        error = await errorOf(
          method === 'run' ? run(research, { until: Report }) : start(research),
        );
        return '';
      }),
    ]);
    const { names } = await go(app);

    expect(error).toBeInstanceOf(NoListenerError);
    expect(error).toMatchObject({ _tag: 'NoListenerError', eventName: 'research' });
    expect(String(error)).toContain('No agent listens to "research" on the main channel');
    expect(names).toEqual(['go', 'done', 'm4trix:run.completed']);
    await expect(app.start(Research.make({ topic: 'x' }))).rejects.toBeInstanceOf(NoListenerError);
  });

  test('options are those of app.start: limits, timeouts, run id, signal, an empty until', async () => {
    const errors: unknown[] = [];
    const app = await start([
      lead(async ({ run, start }) => {
        const attempt = async (options: Omit<Parameters<typeof run>[1], 'until'>) =>
          errors.push(
            await errorOf(run(Research.make({ topic: 'x' }), { ...options, until: Report })),
          );
        await attempt({ maxTokens: 5 });
        // At work, its agent is not idle: once it has begun, for which it gets some time.
        await attempt({ idleTimeout: 200, maxDuration: 300 });
        await attempt({ signal: AbortSignal.timeout(5) });
        await attempt({ signal: AbortSignal.abort(new Error('never mind')) });
        await start(Research.make({ topic: 'x' }), { runId: 'taken' });
        await attempt({ runId: 'taken' });
        await attempt({ maxEvents: -1 });
        errors.push(await errorOf(run(Research.make({ topic: 'x' }), { until: [] })));
        return '';
      }),
      researcher.logic(async (ctx) => {
        ctx.reportUsage({ inputTokens: 6 });
        await untilAborted(ctx);
      }),
    ]);
    await go(app);

    expect(
      errors.map((error) => (error as RunEndedError).outcome?.payload ?? String(error)),
    ).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ kind: 'limit-exceeded' }) }),
      expect.objectContaining({ error: expect.objectContaining({ kind: 'max-duration' }) }),
      expect.objectContaining({ reason: 'client-abort' }),
      'Error: never mind',
      `RunIdInUseError: ${new RunIdInUseError('taken').message}`,
      'Error: ctx.run: maxEvents must be a non-negative integer or Infinity, got -1',
      'Error: ctx.run: name at least one event to wait for',
    ]);
  });

  test('outside a network there is nothing to run in', async () => {
    const errors: unknown[] = [];
    const agent = lead(async ({ run, start }) => {
      errors.push(await errorOf(run(Research.make({ topic: 'x' }), { until: Report })));
      errors.push(await errorOf(start(Research.make({ topic: 'x' }))));
      return '';
    }).produce();
    await agent.invoke();
    expect(errors.map(String)).toEqual([
      'Error: run is only available to an agent running in a network: in a test, pass `run` to `invoke`',
      'Error: start is only available to an agent running in a network: in a test, pass `start` to `invoke`',
    ]);

    // A test can answer in its place.
    const emitted: unknown[] = [];
    await lead(
      async ({ run }) => (await run(Research.make({ topic: 'x' }), { until: Report })).text,
    )
      .produce()
      .invoke({
        emit: (event) => emitted.push(event.payload),
        run: async (event) => ({ text: `faked ${event.name}`, on }),
      });
    expect(emitted).toEqual([{ result: 'faked research' }]);
  });
});

describe('a child run and its parent', () => {
  test('ends with its parent: ended, stored and reported before it', async () => {
    const stored: string[] = [];
    const aborted = vi.fn();
    let atWork = 0;
    const app = await start([
      lead(async ({ run, start, signal }) => {
        void run(Research.make({ topic: 'awaited' }), { until: Report });
        await start(Research.make({ topic: 'started' }));
        await untilAborted({ signal });
        return '';
      }),
      researcher.logic(async (ctx) => {
        atWork++;
        await untilAborted(ctx);
        aborted();
      }),
    ]);
    const run = await app.start(Go.make({ n: 0 }), { runId: 'top' });
    await vi.waitFor(() => expect(atWork).toBe(2));
    expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 3, childRuns: 2 });

    await run.cancel();
    for (const { name, meta } of await eventsOf(run, { children: true })) {
      if (name.startsWith('m4trix:'))
        stored.push(`${meta.runId === 'top' ? 'top' : 'child'} ${name}`);
    }

    expect(aborted).toHaveBeenCalledTimes(2);
    expect(stored.filter((name) => name === 'child m4trix:run.cancelled')).toHaveLength(2);
    expect(stored.filter((name) => name === 'top m4trix:child.ended')).toHaveLength(2);
    expect(stored.at(-1)).toBe('top m4trix:run.cancelled');
    const ends = (await eventsOf(run)).filter(({ name }) => name === 'm4trix:child.ended');
    expect(ends.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ status: 'cancelled' }),
      expect.objectContaining({ status: 'cancelled' }),
    ]);
  });

  test('says parent-ended, whatever ended the parent', async () => {
    const reasons: unknown[] = [];
    const endings: Record<string, (ctx: LeadContext) => Promise<string>> = {
      answers: async () => 'done',
      fails: async () => {
        throw new Error('failed');
      },
      spends: async ({ reportUsage, signal }) => {
        reportUsage({ inputTokens: 11 });
        await untilAborted({ signal });
        return '';
      },
    };
    for (const [how, ending] of Object.entries(endings)) {
      const app = await start(
        [
          lead(async (ctx) => {
            const child = await ctx.start(Research.make({ topic: how }));
            void child.outcome().then((outcome) => reasons.push(outcome.payload));
            return ending(ctx);
          }),
          researcher.logic(untilAborted),
        ],
        { maxTokens: 10 },
      );
      await go(app);
    }

    await vi.waitFor(() => expect(reasons).toHaveLength(3));
    for (const reason of reasons) expect(reason).toMatchObject({ reason: 'parent-ended' });
  });

  test('what `run` begins ends with the call: a return without waiting, a failure', async () => {
    const outcomes: Array<Promise<unknown>> = [];
    let begun = 0;
    const network = [
      Agent.of('lead')
        .listensTo([Go])
        .emits([Research])
        .logic(async ({ run, triggerEvent }) => {
          void run(Research.make({ topic: 'x' }), { until: Report });
          await vi.waitFor(() => expect(begun).toBe(triggerEvent.payload.n));
          if (triggerEvent.payload.n === 2) throw new Error('failed');
        }),
      researcher.logic(async (ctx) => {
        begun++;
        outcomes.push(untilAborted(ctx));
        await untilAborted(ctx);
      }),
    ];
    const app = await start(network, { onAgentError: 'continue' });
    for (const n of [1, 2]) {
      const run = await app.start(Go.make({ n }));
      let ended: unknown;
      for await (const { name, payload } of run.events()) {
        if (name !== 'm4trix:child.ended') continue;
        ended = payload;
        break;
      }
      expect(ended).toMatchObject({ status: 'cancelled' });
      // The parent goes on: only the call was over.
      expect(inspectEventPlane(app.plane).activeRuns).toBe(1);
      await run.cancel();
    }
    await Promise.all(outcomes);
  });

  test('what `start` begins goes on when the invocation is over, and the parent is not over before', async () => {
    let finish = (): void => {};
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Research])
        .logic(async ({ triggerEvent, start }) => {
          if (triggerEvent.payload.n === 1) return;
          await start(Research.make({ topic: 'x' }));
        }),
      researcher.logic(async (ctx) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        await research(ctx);
        ctx.complete();
      }),
    ]);
    const run = await app.start(Go.make({ n: 0 }));
    const childless = await app.start(Go.make({ n: 1 }));
    expect(await childless.outcome()).toMatchObject({ payload: { reason: 'settled' } });
    expect(await Promise.race([run.outcome(), 'going on'])).toBe('going on');
    finish();

    expect(await run.outcome()).toEqual({ status: 'completed', payload: { reason: 'settled' } });
    expect(namesOf(await eventsOf(run))).toEqual([
      'go',
      'm4trix:child.started',
      'm4trix:child.ended',
      'm4trix:run.completed',
    ]);
  });

  test('a handle of ctx.start follows the child, and stops it', async () => {
    const app = await start([
      lead(async ({ start }) => {
        const child = await start(Research.make({ topic: 'x' }), { contextId: 'talk' });
        expectTypeOf(child).toEqualTypeOf<RunHandle>();
        expect(child.contextId).toBe('talk');
        const events = eventsOf(child);
        expect(await child.cancel()).toBe(true);
        expect(await child.outcome()).toMatchObject({ payload: { reason: 'requested' } });
        return namesOf(await events).join();
      }),
      researcher.logic(untilAborted),
    ]);

    expect((await go(app)).result).toBe('research,m4trix:run.cancelled');
  });

  test('a run that is over begins none', async () => {
    const errors: unknown[] = [];
    let hasBegun = false;
    const app = await start([
      lead(async ({ run, start, signal }) => {
        hasBegun = true;
        await untilAborted({ signal });
        const research = Research.make({ topic: 'x' });
        errors.push(await errorOf(run(research, { until: Report })));
        errors.push(await errorOf(start(research)));
        return '';
      }),
      researcher.logic(research),
    ]);
    const run = await app.start(Go.make({ n: 0 }));
    await vi.waitFor(() => expect(hasBegun).toBe(true));
    await run.cancel();
    await vi.waitFor(() => expect(errors).toHaveLength(2));

    for (const error of errors) expect(error).toBeInstanceOf(AgentAbortedError);
    // What it says after that are its last words.
    expect(namesOf(await eventsOf(run))).toEqual(['go', 'done', 'm4trix:run.cancelled']);
  });

  test('nor does one whose agent has just ended it', async () => {
    let error: unknown;
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Research])
        .logic(async ({ start, complete }) => {
          complete();
          error = await errorOf(start(Research.make({ topic: 'x' })));
        }),
      researcher.logic(research),
    ]);
    const run = await app.start(Go.make({ n: 0 }));

    expect(namesOf(await eventsOf(run))).toEqual(['go', 'm4trix:run.completed']);
    await vi.waitFor(() => expect(error).toBeInstanceOf(AgentAbortedError));
  });

  test('acts for the principal of its parent, and is reached like any run', async () => {
    const Asked = AgentNetworkEvent.of('asked', S.Struct({}));
    const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
    let asked: Envelope['meta'] | undefined;
    let principal: unknown;
    const app = await start([
      lead(async ({ run }) => (await run(Research.make({ topic: 'x' }), { until: Report })).text),
      Agent.of('researcher')
        .listensTo([Research])
        .emits([Asked, Report])
        .logic(async (ctx) => {
          principal = ctx.principal;
          const { text } = await ctx.ask(Asked.make({}), Answer);
          ctx.emit(Report.make({ text, on }));
        }),
      Agent.of('watcher')
        .listensTo([Asked])
        .logic(async ({ triggerEvent }) => {
          asked = triggerEvent.meta;
        }),
    ]);
    const eve = { id: 'eve', roles: ['admin'] };
    const answer = app.run(Go.make({ n: 0 }), { until: Done, principal: eve });
    await vi.waitFor(() => expect(asked).toBeDefined());
    const meta = asked as Envelope['meta'];

    expect(principal).toEqual(eve);
    expect(meta).toMatchObject({ principalId: 'eve', parentRunId: expect.any(String) });
    expect(await app.reply(meta, Answer.make({ text: 'no' }), { principal: { id: 'bob' } })).toBe(
      false,
    );
    expect(await app.reply(meta, Answer.make({ text: 'yes' }), { principal: eve })).toBe(true);
    expect((await answer).result).toBe('yes');
  });

  test('a claim of a parent from outside is dropped', async () => {
    let meta: Envelope['meta'] | undefined;
    const network = networkOf([
      Agent.of('listener')
        .listensTo([Go])
        .logic(async ({ triggerEvent, complete }) => {
          meta = triggerEvent.meta;
          complete();
        }),
    ]);
    const app = await network.start();
    apps.push(app);
    const forged = Go.makeBound({ runId: 'r', contextId: 'c', parentRunId: 'top' }, { n: 1 });
    const { Effect } = await import('effect');
    await Effect.runPromise(
      app.plane.publishToChannels([...network.getChannels().values()], forged),
    );
    await vi.waitFor(() => expect(meta).toBeDefined());

    expect(meta).toMatchObject({ runId: 'r', depth: 0 });
    expect(meta).not.toHaveProperty('parentRunId');
  });
});

describe('a tree of runs', () => {
  /** Runs itself one level deeper until `depth`, then does `leaf`. */
  const nesting = (
    depth: number,
    leaf: (ctx: { signal: AbortSignal; reportUsage: LeadContext['reportUsage'] }) => Promise<void>,
    options?: { maxTokens?: number },
  ) =>
    Agent.of('nesting')
      .listensTo([Nested])
      .emits([Nested, Report])
      .logic(async (ctx) => {
        const { level } = ctx.triggerEvent.payload;
        ctx.reportUsage({ inputTokens: 1, costUsd: 0.5, model: `level-${level}` });
        if (level === depth) await leaf(ctx);
        else await ctx.run(Nested.make({ level: level + 1 }), { ...options, until: Report });
        ctx.emit(Report.make({ text: `level ${level}`, on }));
      });
  const usageOf = (events: readonly Envelope[], runId: string) => {
    const end = events.find((event) => event.meta.runId === runId && isRunEndEnvelope(event));
    const { usage } = end?.payload as { usage?: { totalTokens: number; costUsd: number } };
    return usage && [usage.totalTokens, usage.costUsd];
  };
  /** The runs of a tree, from the top down. */
  const linesOf = (events: readonly Envelope[]) => [
    ...new Set(events.map(({ meta }) => meta.runId)),
  ];

  test('usage of a run includes that of the runs below it', async () => {
    const app = await start([
      nesting(2, async ({ reportUsage }) => reportUsage({ outputTokens: 10 })),
    ]);
    const run = await app.start(Nested.make({ level: 0 }), { until: Report });
    const events = await eventsOf(run, { children: true });
    const runs = linesOf(events);

    expect(runs).toHaveLength(3);
    expect(runs.map((runId) => usageOf(events, runId))).toEqual([
      [13, 1.5],
      [12, 1],
      [11, 0.5],
    ]);
    const top = events.find((event) => event.meta.runId === runs[0] && isRunEndEnvelope(event));
    expect(top?.payload).toMatchObject({
      usage: { byModel: { 'level-0': { inputTokens: 1 }, 'level-2': { inputTokens: 1 } } },
    });
    // The end of a child says what it and those below it used.
    const ended = events.find(
      ({ name, meta }) => name === 'm4trix:child.ended' && meta.runId === runs[0],
    );
    expect(ended?.payload).toMatchObject({ usage: { totalTokens: 12 } });
  });

  test.each([
    // None of them may spend more than the top.
    ['failed', undefined],
    // They may, but the top may not.
    ['cancelled', { maxTokens: 1_000 }],
  ])('a grandchild that spends what the top may spend ends all of them: %s', async (end, options) => {
    const spending = async (ctx: Parameters<Parameters<typeof nesting>[1]>[0]) => {
      ctx.reportUsage({ inputTokens: 100 });
      await untilAborted(ctx);
    };
    const app = await start([nesting(2, spending, options)]);
    const run = await app.start(Nested.make({ level: 0 }), { until: Report, maxTokens: 50 });
    const events = await eventsOf(run, { children: true });
    const ends = events.filter(isRunEndEnvelope);

    expect(ends.map(({ name }) => name)).toEqual([
      `m4trix:run.${end}`,
      `m4trix:run.${end}`,
      'm4trix:run.failed',
    ]);
    expect(ends.map(({ meta }) => meta.runId)).toEqual(linesOf(events).reverse());
    expect(ends.at(-1)?.payload).toMatchObject({
      agentId: 'nesting',
      error: { kind: 'limit-exceeded', limit: 'tokens', max: 50 },
      usage: { totalTokens: 103 },
    });
  });

  test('cancelled from the top, from the bottom up', async () => {
    let atWork = false;
    const app = await start([
      nesting(2, async (ctx) => {
        atWork = true;
        await untilAborted(ctx);
      }),
    ]);
    const run = await app.start(Nested.make({ level: 0 }));
    await vi.waitFor(() => expect(atWork).toBe(true));
    await app.cancel(run.runId);
    const events = await eventsOf(run, { children: true });

    expect(
      events
        .filter(isRunEndEnvelope)
        .map(({ meta, payload }) => [meta.runId, (payload as { reason: string }).reason]),
    ).toEqual(
      linesOf(events)
        .reverse()
        .map((runId, i) => [runId, i === 2 ? 'requested' : 'parent-ended']),
    );
  });

  test('maxDepth ends one that runs itself for ever', async () => {
    const app = await start([nesting(Number.POSITIVE_INFINITY, async () => {})], { maxDepth: 6 });
    const run = await app.start(Nested.make({ level: 0 }), { until: Report });
    const events = await eventsOf(run, { children: true });
    const ends = events.filter(isRunEndEnvelope).map(({ payload }) => payload);

    // Every level takes a hop: the one at depth 7 is too deep, and those above fail with it.
    expect(ends).toHaveLength(8);
    expect(ends[0]).toMatchObject({ error: { kind: 'limit-exceeded', limit: 'depth', max: 6 } });
    for (const end of ends.slice(1)) {
      expect(end).toMatchObject({ error: { name: 'RunEndedError', kind: 'agent-error' } });
    }
  });

  test('app.stop() ends the top runs with shutdown, the others with their parents', async () => {
    let atWork = 0;
    const app = await start([
      nesting(1, async (ctx) => {
        atWork++;
        await untilAborted(ctx);
      }),
    ]);
    const runs = await Promise.all([0, 0].map((level) => app.start(Nested.make({ level }))));
    await vi.waitFor(() => expect(atWork).toBe(2));
    await app.stop();

    for (const run of runs) {
      const ends = (await eventsOf(run, { children: true })).filter(isRunEndEnvelope);
      expect(ends.map(({ payload }) => (payload as { reason: string }).reason)).toEqual([
        'parent-ended',
        'shutdown',
      ]);
    }
  });

  test('app.stop({ drain }) lets a run finish that begins more runs meanwhile', async () => {
    let goOn: (() => void) | undefined;
    const app = await start([
      lead(async ({ run }) => {
        await new Promise<void>((resolve) => {
          goOn = resolve;
        });
        return (await run(Research.make({ topic: 'late' }), { until: Report })).text;
      }),
      researcher.logic(research),
    ]);
    const answer = app.run(Go.make({ n: 0 }), { until: Done });
    await vi.waitFor(() => expect(goOn).toBeDefined());
    const stopping = app.stop({ drain: '5 seconds' });
    goOn?.();

    expect((await answer).result).toBe('about late');
    await stopping;
  });
});

describe('a run whose end meets that of its children', () => {
  /** Each run ended once, the children before their parent, which told of the end of each. */
  const expectOneEndEach = (events: readonly Envelope[], children: number): void => {
    const ends = events.filter(isRunEndEnvelope).map(({ meta }) => meta.runId);
    expect(new Set(ends).size).toBe(children + 1);
    expect(ends).toHaveLength(children + 1);
    expect(ends.at(-1)).toBe(events.at(-1)?.meta.runId);
    expect(namesOf(events).filter((name) => name === 'm4trix:child.ended')).toHaveLength(children);
  };

  test('its agent fails while three are going on', async () => {
    let begun = 0;
    const app = await start([
      lead(async ({ run }) => {
        const answers = ['a', 'b', 'c'].map((topic) =>
          run(Research.make({ topic }), { until: Report }),
        );
        await vi.waitFor(() => expect(begun).toBe(3));
        // One of them fails the invocation, and with it the others.
        return (await Promise.all(answers)).join();
      }),
      researcher.logic(async (ctx) => {
        if (++begun === 3) throw new Error('no such topic');
        await untilAborted(ctx);
      }),
    ]);
    const { events, end } = await go(app, { children: true });

    expectOneEndEach(events, 3);
    expect(
      events
        .filter(({ name }) => name === 'm4trix:child.ended')
        .map(({ payload }) => (payload as { status: string }).status)
        .sort(),
    ).toEqual(['cancelled', 'cancelled', 'failed']);
    expect(end).toMatchObject({ agentId: 'lead', error: { name: 'RunEndedError' } });
  });

  test.each([
    ['the child first', ['child', 'parent']],
    ['the parent first', ['parent', 'child']],
  ])('both end in the same moment, %s', async (_, order) => {
    const ends = new Map<string, () => void>();
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Research])
        .logic(async ({ start, complete }) => {
          await start(Research.make({ topic: 'x' }), { until: Report });
          ends.set('parent', complete);
        }),
      researcher.logic(async (ctx) => {
        ends.set('child', () => ctx.emit(Report.make({ text: 'just in time', on })));
        await untilAborted(ctx);
      }),
    ]);
    const run = await app.start(Go.make({ n: 0 }));
    await vi.waitFor(() => expect(ends.size).toBe(2));
    for (const which of order) ends.get(which)?.();
    const events = await eventsOf(run, { children: true });

    expectOneEndEach(events, 1);
    expect(events.at(-1)).toMatchObject({
      name: 'm4trix:run.completed',
      meta: { runId: run.runId },
    });
    // However it ended, the parent says the same as the child itself.
    const [childEnd] = events.filter(isRunEndEnvelope);
    const told = events.find(({ name }) => name === 'm4trix:child.ended')?.payload;
    expect(`m4trix:run.${(told as { status: string }).status}`).toBe(childEnd?.name);
  });

  test('the store hangs: the tree is over all the same, and complete once it answers', async () => {
    const inner = createInMemoryNetworkStore();
    const keys = new Map<string, AgentNetworkStoreKey>();
    const answers = gate();
    let hangs = false;
    let atWork = 0;
    const app = await start(
      [
        lead(async ({ run }) => (await run(Research.make({ topic: 'x' }), { until: Report })).text),
        Agent.of('researcher')
          .listensTo([Research])
          .emits([Nested, Report])
          .logic(async ({ run }) => void (await run(Nested.make({ level: 2 }), { until: Report }))),
        Agent.of('assistant')
          .listensTo([Nested])
          .logic(async (ctx) => {
            atWork++;
            await untilAborted(ctx);
          }),
      ],
      {
        logger: { warn: () => {}, error: () => {} },
        store: onEachWrite(inner, async ({ meta }, goOn) => {
          if (hangs && meta.parentRunId) await answers.wait;
          keys.set(meta.runId, storeKeyOf(meta));
          await goOn();
        }),
      },
    );
    const run = await app.start(Go.make({ n: 0 }));
    await vi.waitFor(() => expect(atWork).toBe(1));
    hangs = true;
    vi.useFakeTimers({ toFake: CLOCK });
    try {
      let isOver = false;
      void run.cancel().then(() => {
        isOver = true;
      });
      let seconds = 0;
      for (; !isOver && seconds < 60; seconds++) await vi.advanceTimersByTimeAsync(1_000);
      // Each of the two levels below waits for the store: for its own end, and for what it says of
      // that of its child.
      expect(seconds).toBeLessThanOrEqual(2 * 10);
    } finally {
      vi.useRealTimers();
    }
    expect(await run.outcome()).toMatchObject({ payload: { reason: 'requested' } });
    expect(namesOf(await eventsOf(run)).at(-1)).toBe('m4trix:run.cancelled');

    answers.open();
    await vi.waitFor(() => expect(inspectEventPlane(app.plane)).toMatchObject(NOTHING_LEFT));
    expect(keys.size).toBe(3);
    for (const [runId, key] of keys) {
      const own = await inner.readRun(key, runId);
      expect(own.filter(isRunEndEnvelope)).toEqual([own.at(-1)]);
    }
  });
});

describe('ChildRunEnded', () => {
  const Finished = AgentNetworkEvent.of('finished', S.Struct({ text: S.String }));

  test('tells agents of the end of what was started, with its result', async () => {
    const seen: string[] = [];
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Research])
        .logic(async ({ run, start }) => {
          await run(Research.make({ topic: 'awaited' }), { until: Report });
          await start(Research.make({ topic: 'started' }), { until: Report });
        }),
      researcher.logic(research),
      Agent.of('collector')
        .listensTo([ChildRunEnded])
        .emits([Finished])
        .logic(async ({ triggerEvent, emit }) => {
          const { status, event, agentId, result } = triggerEvent.payload;
          expectTypeOf(status).toEqualTypeOf<'completed' | 'failed' | 'cancelled'>();
          seen.push(`${agentId} ${event} ${status}`);
          expectTypeOf(result?.meta.eventId).toEqualTypeOf<string | undefined>();
          const { payload } = Report.decode(result);
          expect(payload.on).toEqual(on);
          emit(Finished.make({ text: payload.text }));
        }),
      // One that listens to everything is no listener of what the runtime says.
      Agent.of('observer').logic(async ({ triggerEvent }) => {
        seen.push(`observed ${(triggerEvent as Envelope).name}`);
      }),
    ]);
    const run = await app.start(Go.make({ n: 0 }), { until: Finished });
    const events = await eventsOf(run);

    expect(seen.filter((line) => !line.startsWith('observed'))).toEqual([
      'lead research completed',
    ]);
    expect(seen.filter((line) => line.startsWith('observed m4trix'))).toEqual([]);
    expect(events.at(-2)?.payload).toEqual({ text: 'about started' });
    // The end of a run is no step deeper than what its agent was handling when it began it.
    const ended = events.filter(({ name }) => name === 'm4trix:child.ended');
    expect(ended.map(({ meta }) => meta.depth)).toEqual([0, 0]);
    expect(events.at(-2)?.meta.depth).toBe(1);
  });

  test.each([
    ['is not lost on a run whose store takes long', false],
    ['does not follow the end of a run that was cancelled meanwhile', true],
  ])('%s', async (_, isCancelled) => {
    const inner = createInMemoryNetworkStore();
    const store = gate();
    const report = gate();
    let isStuck = false;
    let ended: string | undefined;
    const app = await start(
      [
        Agent.of('lead')
          .listensTo([Go])
          .emits([Research, Dropped])
          .logic(async ({ start, emit }) => {
            const child = await start(Research.make({ topic: 'x' }), { until: Report });
            void child.outcome().then(({ status }) => {
              ended = status;
            });
            emit(Dropped.make({ why: 'slow' }));
          }),
        researcher.logic(async (ctx) => {
          await report.wait;
          await research(ctx);
        }),
        Agent.of('collector')
          .listensTo([ChildRunEnded])
          .emits([Finished])
          .logic(async ({ emit }) => emit(Finished.make({ text: 'told' }))),
      ],
      {
        store: onEachWrite(inner, async ({ name }, goOn) => {
          isStuck ||= name === 'dropped';
          if (name === 'dropped') await store.wait;
          await goOn();
        }),
      },
    );
    const run = await app.start(Go.make({ n: 0 }), { until: Finished });
    await vi.waitFor(() => expect(isStuck).toBe(true));
    vi.useFakeTimers({ toFake: CLOCK });
    try {
      report.open();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(ended).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
    const cancelled = isCancelled && run.cancel();
    store.open();
    await cancelled;

    expect(namesOf(await eventsOf(run)).slice(3)).toEqual(
      isCancelled
        ? ['m4trix:run.cancelled']
        : ['m4trix:child.ended', 'finished', 'm4trix:run.completed'],
    );
  });

  test.each([
    ['durable', Report],
    ['transient', AgentNetworkEvent.of('report', Report.payload, { transient: true })],
  ])('only who listens to it gets a %s answer: nothing else says what is in it', async (_, Answer) => {
    const store = createInMemoryNetworkStore();
    const stored: Envelope[] = [];
    const traced: Array<Pick<Envelope, 'name' | 'meta'>> = [];
    const heard: unknown[] = [];
    const logged = vi.fn();
    const log = { debug: logged, info: logged, warn: logged, error: logged };
    const Started = AgentNetworkEvent.of('started', S.Struct({}));
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent, createChannel }) => {
        const client = createChannel('client');
        const internal = createChannel('internal').events([Answer]);
        registerAgent(
          Agent.of('lead')
            .listensTo([Go])
            .emits([Research, Started])
            .logic(async ({ run, start, emit }) => {
              await run(Research.make({ topic: 'a secret' }), { until: Answer });
              await start(Research.make({ topic: 'a secret' }), { until: Answer });
              emit(Started.make({}));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(client);
        registerAgent(
          Agent.of('researcher')
            .listensTo([Research])
            .emits([Answer])
            .logic(async ({ emit }) => emit(Answer.make({ text: 'a secret', on }))),
        )
          .subscribe(mainChannel)
          .publishTo(internal);
        registerAgent(
          Agent.of('collector')
            .listensTo([ChildRunEnded, Started])
            .emits([Finished])
            .logic(async ({ triggerEvent, history, emit }) => {
              if (triggerEvent.name !== ChildRunEnded.name) return;
              heard.push(Answer.decode(triggerEvent.payload.result).payload);
              // The history has what everybody else gets, for the agent as well.
              heard.push((await history.latest(ChildRunEnded))?.event.payload.result);
              emit(Finished.make({ text: 'done' }));
            }),
        )
          .subscribe(client)
          .publishTo(client);
      },
      {
        logger: log,
        networkTracer: {
          ...noopNetworkTracer,
          onEventPublish: async (event) => void traced.push(event),
          onAgentInvokeStart: async (invocation) => {
            traced.push(invocation.trigger);
            return noopNetworkTracer.onAgentInvokeStart(invocation);
          },
        },
        store: onEachWrite(store, async (event, goOn) => {
          stored.push(event);
          await goOn();
        }),
      },
    );
    const app = await network.start();
    apps.push(app);
    const sent = eventsOf(await app.start(Go.make({ n: 0 }), { runId: 'top', until: Finished }));
    const events = await sent;

    const told = { name: 'report', meta: { eventId: expect.any(String) } };
    expect(heard).toEqual([{ text: 'a secret', on }, told]);
    const ended = events.filter(({ name }) => name === 'm4trix:child.ended');
    expect(ended.map(({ payload }) => (payload as ChildEndedPayload).result)).toEqual([told, told]);
    const ofTheRun = [stored, traced].map((all) => all.filter(({ meta }) => meta.runId === 'top'));
    for (const some of ofTheRun) {
      expect(some.map(({ name }) => name)).toContain('m4trix:child.ended');
    }
    expect(JSON.stringify([events, ofTheRun, logged.mock.calls])).not.toContain('a secret');
    // The answer is where it says: with the events of the run that gave it.
    const [{ result } = {}] = ended.map(({ payload }) => payload as ChildEndedPayload);
    expect(stored.map(({ meta }) => meta.eventId).includes(result?.meta.eventId)).toBe(
      !Answer.transient,
    );
  });

  test.each(['endsOn', 'until'] as const)('can be the event that ends a run: %s', async (how) => {
    const starter = lead(async ({ start, signal }) => {
      await start(Research.make({ topic: 'x' }), { until: Report });
      await untilAborted({ signal });
      return 'too late';
    });
    const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
      for (const agent of [starter, researcher.logic(research)]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
      if (how === 'endsOn') endsOn(ChildRunEnded, ({ payload }) => payload.status === 'completed');
    });
    expect(network.validate()).toEqual({ errors: [], warnings: [] });
    const app = await network.start();
    apps.push(app);

    const run = await app.start(Go.make({ n: 1 }), how === 'until' ? { until: ChildRunEnded } : {});

    expect(await run.outcome()).toMatchObject({
      status: 'completed',
      payload: { reason: 'terminal-event', event: 'm4trix:child.ended' },
    });
  });

  test('its schema takes all that the runtime may say about a run', () => {
    type Payload = typeof ChildRunEnded.payload.Type;
    expectTypeOf<ChildEndedPayload>().toExtend<Payload>();
    expectTypeOf<Payload['status']>().toEqualTypeOf<ChildEndedPayload['status']>();
    expectTypeOf<Payload['usage']>().toExtend<ChildEndedPayload['usage']>();
    expectTypeOf<NonNullable<Payload['error']>['kind']>().toEqualTypeOf<
      SerializedRunError['kind']
    >();
    expect(ChildRunEnded.name).toBe(RunLifecycleEvent.childEnded);
  });

  /** Begins the next run whenever one is over, until `count` are. */
  const oneAfterTheOther = (count: number) => {
    let runs = 0;
    return Agent.of('loop')
      .listensTo([Go, ChildRunEnded])
      .emits([Research, Finished])
      .logic(async ({ start, emit }) => {
        if (runs++ === count) emit(Finished.make({ text: `${count} runs` }));
        else await start(Research.make({ topic: 'again' }), { until: Report });
      });
  };

  test('one that starts the next run whenever one is over can go on for long', async () => {
    const app = await start([oneAfterTheOther(60), researcher.logic(research)], { maxDepth: 3 });

    expect(await app.run(Go.make({ n: 0 }), { until: Finished })).toEqual({ text: '60 runs' });
  });

  test('and for ever ends at maxRuns', async () => {
    const agents = [oneAfterTheOther(Number.POSITIVE_INFINITY), researcher.logic(research)];
    const app = await start(agents, { maxRuns: 9 });
    const run = await app.start(Go.make({ n: 0 }));

    expect(await run.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'limit-exceeded', limit: 'runs', max: 9 } },
    });
  });

  test('is the word of the runtime: no agent can emit it', async () => {
    const app = await start([
      Agent.of('forger')
        .listensTo([Go])
        .emits([ChildRunEnded])
        .logic(async ({ emit }) => {
          emit(
            ChildRunEnded.make({
              runId: 'r',
              contextId: 'c',
              event: 'e',
              agentId: 'a',
              status: 'completed',
            }),
          );
        }),
    ]);
    const outcome = await (await app.start(Go.make({ n: 0 }))).outcome();

    expect(outcome).toMatchObject({
      status: 'failed',
      error: expect.any(EmitValidationError),
      payload: { error: { kind: 'invalid-emit', event: 'm4trix:child.ended' } },
    });
  });
});

describe('.concurrency(n) while an invocation waits for a child', () => {
  /** Counts the invocations at work, those that wait for a child left out. */
  const counter = () => {
    let now = 0;
    let peak = 0;
    return {
      peak: () => peak,
      enter: () => {
        peak = Math.max(peak, ++now);
      },
      leave: () => {
        now--;
      },
    };
  };

  test('gives its place up: a capped agent can run itself', async () => {
    const work = counter();
    const app = await start([
      Agent.of('nesting')
        .listensTo([Nested])
        .emits([Nested, Report])
        .concurrency(1)
        .logic(async ({ triggerEvent, run, emit }) => {
          const { level } = triggerEvent.payload;
          work.enter();
          await new Promise((resolve) => setTimeout(resolve, 1));
          if (level < 3) {
            work.leave();
            const children = [1, 2].map(() =>
              run(Nested.make({ level: level + 1 }), { until: Report }),
            );
            await Promise.all(children);
            // It took a place again before it went on.
            work.enter();
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          work.leave();
          emit(Report.make({ text: '', on }));
        }),
    ]);

    await Promise.all([0, 0, 0].map((level) => app.run(Nested.make({ level }), { until: Report })));
    expect(work.peak()).toBe(1);
  });

  test('waits at once, one cut short, a race, a cancelled run: the places still add up', async () => {
    const work = counter();
    let waiting = 0;
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Research, Done])
        .concurrency(2)
        .logic(async ({ triggerEvent, run, emit }) => {
          const topic = (name: string, signal?: AbortSignal) =>
            run(Research.make({ topic: name }), { until: Report, signal });
          const atWork = async () => {
            work.enter();
            await new Promise((resolve) => setImmediate(resolve));
            work.leave();
          };
          await atWork();
          if (triggerEvent.payload.n === 1) {
            waiting++;
            await Promise.all([topic('never'), topic('never')]);
          }
          await topic('quick');
          await atWork();
          const cut = new AbortController();
          const never = topic('never', cut.signal);
          await topic('quick').then(() => cut.abort());
          await expect(never).rejects.toMatchObject({ outcome: { status: 'cancelled' } });
          await atWork();
          await Promise.race([topic('quick'), topic('never')]);
          emit(Done.make({ result: '' }));
        }),
      researcher.logic(async (ctx) => {
        if (ctx.triggerEvent.payload.topic === 'never') await untilAborted(ctx);
        else await research(ctx);
      }),
    ]);
    const sixRuns = () =>
      Promise.all(Array.from({ length: 6 }, () => app.run(Go.make({ n: 0 }), { until: Done })));
    await sixRuns();
    // Cancelled while they wait: none of their places is kept, or given back twice.
    const cancelled = [1, 1, 1, 1].map((n) => app.start(Go.make({ n })));
    await vi.waitFor(() => expect(waiting).toBe(4));
    await Promise.all(cancelled.map(async (run) => (await run).cancel()));
    await sixRuns();

    expect(work.peak()).toBe(2);
  });
});

describe('tools', () => {
  const nothing = Tool.of({ name: 'research', description: 'Researches a topic' })
    .input(S.Struct({ topic: S.String }))
    .output(S.String)
    .emits([Research]);
  const withTool = (
    tool: ReturnType<typeof nothing.define>,
    use: (call: () => Promise<unknown>) => Promise<string>,
  ) =>
    Agent.of('lead')
      .listensTo([Go])
      .emits([Done])
      .tools(tool)
      .logic(async ({ tools, emit }) => {
        const [bound] = tools.toTools();
        const result = await use(() => Promise.resolve(bound?.execute({ topic: 'bees' })));
        emit(Done.make({ result }));
      });

  test('run and start what they declare, in the run of their agent', async () => {
    const tool = nothing.define(async ({ input, run, start }) => {
      const { text } = await run(Research.make(input), { until: Report });
      expectTypeOf(text).toEqualTypeOf<string>();
      // @ts-expect-error - "done" is not among the tool's emits
      const undeclared = () => start(Done.make({ result: '' }));
      expect(undeclared).toBeTypeOf('function');
      const child = await start(Research.make(input), { until: Report });
      return `${text}, ${(await child.outcome()).status}`;
    });
    const app = await start([
      withTool(tool, async (call) => String(await call())),
      researcher.logic(research),
    ]);
    const { result, events } = await go(app, { children: true });

    expect(result).toBe('about bees, completed');
    expect(events.filter(({ name }) => name === 'research').map(({ meta }) => meta.agentId)).toEqual([
      'lead',
      'lead',
    ]);
  });

  test('a child ends with the attempt it was run in: at its timeout, and when it is cancelled', async () => {
    const ended = vi.fn();
    const agents = [
      researcher.logic(async (ctx) => {
        await untilAborted(ctx);
        ended();
      }),
    ];
    // Time enough for the agent of the child to begin.
    const tool = nothing.timeout(250).define(async ({ input, run }) => {
      const { text } = await run(Research.make(input), { until: Report });
      return text;
    });
    let error: unknown;
    const app = await start([
      withTool(tool, async (call) => {
        error = await errorOf(call());
        await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
        return 'went on';
      }),
      ...agents,
    ]);
    const { result, events } = await go(app);

    expect(error).toBeInstanceOf(ToolTimeoutError);
    expect(result).toBe('went on');
    expect(events.find(({ name }) => name === 'm4trix:child.ended')?.payload).toMatchObject({
      status: 'cancelled',
    });
  });

  test('a tool that returns without waiting, or fails, leaves none behind; its retry runs anew', async () => {
    const seen: string[] = [];
    let attempts = 0;
    const tool = nothing.retry({ times: 1 }).define(async ({ input, run }) => {
      attempts++;
      const child = run(Research.make({ topic: `${input.topic} ${attempts}` }), { until: Report });
      await vi.waitFor(() => expect(seen).toHaveLength(attempts));
      if (attempts === 1) throw new Error('again');
      void child;
      return 'did not wait';
    });
    const app = await start([
      withTool(tool, async (call) => String(await call())),
      researcher.logic(async (ctx) => {
        seen.push(ctx.triggerEvent.payload.topic);
        await untilAborted(ctx);
      }),
    ]);
    const { result, events } = await go(app);

    expect(result).toBe('did not wait');
    expect(seen).toEqual(['bees 1', 'bees 2']);
    expect(
      events.filter(({ name }) => name === 'm4trix:child.ended').map(({ payload }) => payload),
    ).toEqual([
      expect.objectContaining({ status: 'cancelled' }),
      expect.objectContaining({ status: 'cancelled' }),
    ]);
  });

  test('a failed child is an error of the tool, with the RunEndedError as its cause', async () => {
    const tool = nothing.define(async ({ input, run }) => {
      return (await run(Research.make(input), { until: Report })).text;
    });
    let error: unknown;
    const app = await start([
      withTool(tool, async (call) => {
        error = await errorOf(call());
        return '';
      }),
      researcher.logic(async () => {
        throw new Error('library closed');
      }),
    ]);
    await go(app);

    expect(error).toBeInstanceOf(ToolExecutionError);
    expect((error as ToolExecutionError).cause).toBeInstanceOf(RunEndedError);
  });

  test('without a network they reject', async () => {
    const tool = nothing.define(async ({ input, run, start }) => {
      const errors = [
        await errorOf(run(Research.make(input), { until: Report })),
        await errorOf(start(Research.make(input))),
      ];
      return errors.map((error) => (error as Error).message).join('; ');
    });

    expect(await tool.bind({ layers: {} }).execute({ topic: 'x' })).toBe(
      'run is only available to a tool of an agent running in a network: in a test, pass `run` to `bind`; ' +
        'start is only available to a tool of an agent running in a network: in a test, pass `start` to `bind`',
    );
  });
});
