import { Effect, Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ChannelName } from '../identifiers/channel-name.js';
import {
  type NetworkTracer,
  noopNetworkTracer,
  noopRunTraceScope,
} from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { inspectEventPlane } from './event-plane.js';

const Go = AgentNetworkEvent.of('go', S.Struct({ sections: S.Number }));
const Draft = AgentNetworkEvent.of('draft', S.Struct({ n: S.Number }));
const Text = AgentNetworkEvent.of('text', S.Struct({ n: S.Number }));
const Part = AgentNetworkEvent.of('part', S.Struct({ n: S.Number, part: S.Number }));
const Report = AgentNetworkEvent.of('report', S.Struct({ texts: S.Array(S.Number) }));

/** A promise with its resolver, for holding an invocation until the test lets it go. */
function gate() {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** What the writers of a test do: who started, in which order, and how many at once. */
function desk() {
  const started: number[] = [];
  const gates = new Map<number, ReturnType<typeof gate>>();
  let now = 0;
  let peak = 0;
  return {
    started,
    peak: () => peak,
    now: () => now,
    /** Notes a start and holds the writer until `finish(n)`. */
    write: async (n: number): Promise<void> => {
      started.push(n);
      peak = Math.max(peak, ++now);
      const held = gate();
      gates.set(n, held);
      await held.wait;
      now--;
    },
    finish: (n: number) => gates.get(n)?.open(),
    finishAll: () => {
      for (const held of gates.values()) held.open();
    },
  };
}

/** Asks for `sections` drafts at once, and reports them in the order it asked for them. */
const editor = Agent.of('editor')
  .listensTo([Go])
  .emits([Draft, Report])
  .logic(async ({ triggerEvent, ask, emit }) => {
    const sections = Array.from({ length: triggerEvent.payload.sections }, (_, n) => n);
    const texts = await Promise.all(sections.map((n) => ask(Draft.make({ n }), Text)));
    emit(Report.make({ texts: texts.map(({ n }) => n) }));
  });

const writer = Agent.of('writer').listensTo([Draft]).emits([Text, Part]);
type Write = Parameters<typeof writer.logic>[0];
type Writer = { produce: () => ReturnType<ReturnType<typeof writer.logic>['produce']> };

const networkOf = (agent: Writer, options?: AgentNetworkSetupOptions) =>
  AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const each of [editor, agent]) {
      registerAgent(each).subscribe(mainChannel).publishTo(mainChannel);
    }
  }, options);

const LEFT_BEHIND = { activeRuns: 0, mailboxes: 0, outboxes: 0, pendingEvents: 0 };

describe('.parallel(n)', () => {
  test('handles up to n events of a run at once, started in order; the answers join', async () => {
    const work = desk();
    const app = await networkOf(
      writer.parallel(5).logic(async ({ triggerEvent, emit }) => {
        await work.write(triggerEvent.payload.n);
        emit(Text.make(triggerEvent.payload));
      }),
    ).start();
    const report = app.run(Go.make({ sections: 12 }), { until: Report });

    await vi.waitFor(() => expect(work.started).toEqual([0, 1, 2, 3, 4]));
    // Whoever is done first makes room for the next one, not for all.
    work.finish(3);
    await vi.waitFor(() => expect(work.started).toEqual([0, 1, 2, 3, 4, 5]));
    work.finish(0);
    work.finish(5);
    await vi.waitFor(() => expect(work.started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]));
    const finishing = setInterval(work.finishAll, 1);

    expect((await report).texts).toEqual(Array.from({ length: 12 }, (_, n) => n));
    clearInterval(finishing);
    expect(work.started).toEqual(Array.from({ length: 12 }, (_, n) => n));
    expect(work.peak()).toBe(5);
    await app.stop();
    expect(inspectEventPlane(app.plane)).toMatchObject(LEFT_BEHIND);
  });

  test('Infinity handles them all at once; one at a time is the default', async () => {
    const [all, one] = [desk(), desk()];
    const logic =
      (work: ReturnType<typeof desk>): Write =>
      async ({ triggerEvent, emit }) => {
        await work.write(triggerEvent.payload.n);
        emit(Text.make(triggerEvent.payload));
      };
    const parallel = await networkOf(
      writer.parallel(Number.POSITIVE_INFINITY).logic(logic(all)),
    ).start();
    const serial = await networkOf(writer.logic(logic(one))).start();
    const reports = [parallel, serial].map((app) =>
      app.run(Go.make({ sections: 30 }), { until: Report }),
    );

    await vi.waitFor(() => expect(all.now()).toBe(30));
    const finishing = setInterval(() => {
      for (const work of [all, one]) work.finishAll();
    }, 1);
    await Promise.all(reports);
    clearInterval(finishing);

    expect(all.started).toEqual(Array.from({ length: 30 }, (_, n) => n));
    expect(one.peak()).toBe(1);
    await Promise.all([parallel.stop(), serial.stop()]);
  });

  test('a tracer that answers in any order does not change the order they start in', async () => {
    const started: number[] = [];
    let earlier = 10;
    const networkTracer: NetworkTracer = {
      ...noopNetworkTracer,
      // The later an invocation, the sooner its trace begins.
      onAgentInvokeStart: async ({ trigger }) => {
        await new Promise((resolve) => setTimeout(resolve, 5 * earlier--));
        return noopRunTraceScope(trigger.meta);
      },
    };
    const app = await networkOf(
      writer.parallel(4).logic(async ({ triggerEvent, emit }) => {
        started.push(triggerEvent.payload.n);
        emit(Text.make(triggerEvent.payload));
      }),
      { networkTracer },
    ).start();

    await app.run(Go.make({ sections: 8 }), { until: Report });

    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    await app.stop();
  });

  test('what each invocation emits stays in order', async () => {
    const app = await networkOf(
      writer.parallel(3).logic(async ({ triggerEvent, emit }) => {
        const { n } = triggerEvent.payload;
        for (let part = 0; part < 5; part++) {
          emit(Part.make({ n, part }));
          await new Promise((resolve) => setTimeout(resolve, (n + part) % 3));
        }
        emit(Text.make({ n }));
      }),
    ).start();
    const run = await app.start(Go.make({ sections: 6 }));
    const parts = new Map<number, number[]>();
    for await (const event of run.events([Part, Report])) {
      if (event.name === 'report') break;
      const { n, part } = event.payload as { n: number; part: number };
      parts.set(n, [...(parts.get(n) ?? []), part]);
    }

    expect([...parts.keys()].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    for (const seen of parts.values()) expect(seen).toEqual([0, 1, 2, 3, 4]);
    await app.stop();
  });

  test('the end of the run aborts them all, and starts no further one', async () => {
    const aborted: number[] = [];
    const started: number[] = [];
    const app = await networkOf(
      writer.parallel(3).logic(async ({ triggerEvent, signal }) => {
        const { n } = triggerEvent.payload;
        started.push(n);
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
        aborted.push(n);
      }),
    ).start();
    const run = await app.start(Go.make({ sections: 7 }));
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));

    await run.cancel();

    await vi.waitFor(() => expect(aborted.sort()).toEqual([0, 1, 2]));
    expect(started).toEqual([0, 1, 2]);
    await vi.waitFor(() =>
      expect(inspectEventPlane(app.plane)).toMatchObject({ ...LEFT_BEHIND, rememberedRuns: 1 }),
    );
    await app.stop();
  });

  test('an invocation that fails makes room like any other', async () => {
    const app = await networkOf(
      writer.parallel(2).logic(async ({ triggerEvent, emit }) => {
        const { n } = triggerEvent.payload;
        if (n < 4) throw new Error(`no idea for ${n}`);
        emit(Text.make({ n }));
      }),
      { onAgentError: 'continue' },
    ).start();
    const run = await app.start(Draft.make({ n: 0 }));
    const { runId, contextId } = run;
    for (const n of [1, 2, 3, 4]) {
      const draft = Draft.makeBound({ runId, contextId }, { n });
      await Effect.runPromise(app.plane.publish(ChannelName('main'), draft));
    }

    const names: string[] = [];
    for await (const { name } of run.events()) {
      if (name !== 'draft') names.push(name);
      if (name === 'text') break;
    }

    expect(names).toEqual([...Array(4).fill('m4trix:agent.error'), 'text']);
    await app.stop();
  });

  test('holds together with .concurrency(n), the cap across runs', async () => {
    const [capped, pooled] = [desk(), desk()];
    const peakPerRun = new Map<string, number>();
    const inRun = new Map<string, number>();
    const logic =
      (work: ReturnType<typeof desk>): Write =>
      async ({ triggerEvent, emit }) => {
        const { runId } = triggerEvent.meta;
        const now = (inRun.get(runId) ?? 0) + 1;
        inRun.set(runId, now);
        peakPerRun.set(runId, Math.max(peakPerRun.get(runId) ?? 0, now));
        await work.write(work.started.length);
        inRun.set(runId, (inRun.get(runId) ?? 0) - 1);
        emit(Text.make(triggerEvent.payload));
      };
    // The lower one of the two decides: 2 across the runs; then 2 per run, of 5 across them.
    const apps = await Promise.all([
      networkOf(writer.parallel(5).concurrency(2).logic(logic(capped))).start(),
      networkOf(writer.parallel(2).concurrency(5).logic(logic(pooled))).start(),
    ]);
    const reports = apps.flatMap((app, i) =>
      ['a', 'b'].map((run) =>
        app.run(Go.make({ sections: 6 }), { until: Report, runId: `${i}-${run}` }),
      ),
    );
    await vi.waitFor(() => expect([capped.now(), pooled.now()]).toEqual([2, 4]));
    const finishing = setInterval(() => {
      for (const work of [capped, pooled]) work.finishAll();
    }, 1);
    await Promise.all(reports);
    clearInterval(finishing);

    expect([capped.peak(), pooled.peak()]).toEqual([2, 4]);
    expect([peakPerRun.get('1-a'), peakPerRun.get('1-b')]).toEqual([2, 2]);
    await Promise.all(apps.map((app) => app.stop()));
  });

  test('a full mailbox still holds back who publishes from outside', async () => {
    const work = desk();
    const network = networkOf(
      writer.parallel(2).logic(({ triggerEvent }) => work.write(triggerEvent.payload.n)),
    );
    const app = await network.start({ mailboxCapacity: 1 });
    const published: number[] = [];
    const publishing = (async () => {
      for (let n = 0; n < 5; n++) {
        const draft = Draft.makeBound({ runId: 'r', contextId: 'c' }, { n });
        await Effect.runPromise(app.plane.publish(ChannelName('main'), draft));
        published.push(n);
      }
    })();

    // Two in flight, one in the mailbox; the fourth waits for room.
    await vi.waitFor(() => expect(published).toEqual([0, 1, 2]));
    expect(work.started).toEqual([0, 1]);
    work.finish(1);
    await vi.waitFor(() => expect(published).toEqual([0, 1, 2, 3]));
    expect(work.started).toEqual([0, 1, 2]);
    const finishing = setInterval(work.finishAll, 1);
    await publishing;
    clearInterval(finishing);
    await app.stop();
  });
});

describe('.parallel(n) on the builder', () => {
  test('is known on the agent, one by default, and keeps the type of the builder', () => {
    const built = writer.parallel(3);

    expectTypeOf(built).toEqualTypeOf(writer);
    expect(
      built
        .logic(async () => {})
        .produce()
        .getParallel(),
    ).toBe(3);
    expect(
      writer
        .logic(async () => {})
        .produce()
        .getParallel(),
    ).toBe(1);
  });

  test('takes a positive integer or Infinity', () => {
    expect(() => writer.parallel(1)).not.toThrow();
    expect(() => writer.parallel(Number.POSITIVE_INFINITY)).not.toThrow();
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => writer.parallel(invalid)).toThrow(
        `AgentBuilder.parallel: limit must be a positive integer or Infinity, got ${invalid}`,
      );
    }
  });
});
