import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  type NetworkTraceEndOptions,
  type NetworkTracer,
  noopNetworkTracer,
  noopRunTraceScope,
} from '../tracing/network-tracer.js';
import {
  atWork,
  Done,
  Draft,
  Go,
  staff,
  untilAborted,
  untilLogged,
  untilRunEnds,
} from './handover.spec-helper.js';
import { contextId, listen, open, soon, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, SECOND, wait, waitUntil } from './recovery.spec-helper.js';
import { NetworkStoppedError } from './run-errors.js';

/** A run that goes on in the next process is not over: nobody here is told that it is. */

useFakeProcesses();

const error = expect.objectContaining({
  name: 'NetworkStoppedError',
  goesOnElsewhere: true,
  message: 'The network was stopped, and run r was handed over: it goes on in another process',
});

describe('who waits in the process that stops', () => {
  it('is told that the run goes on elsewhere', async () => {
    const { old, run } = await atWork(untilAborted);
    const events = listen(run.events());
    const waiting = [run.outcome(), Effect.runPromise(old.app.plane.awaitRunEnd('r'))].map((it) =>
      it.catch((error: unknown) => error),
    );
    await soon(old.app.stop());

    expect(await Promise.all(waiting)).toEqual([error, error]);
    await expect(run.outcome()).rejects.toBeInstanceOf(NetworkStoppedError);
    // It ends without a word of the run's end.
    await soon(events.done);
    expect(events.names()).toEqual(['go', 'draft']);
    const again = listen(run.events([Draft]));
    await soon(again.done);
    expect(again.names()).toEqual(['draft']);
    expect(old.app.plane.getRunOutcome('r')).toBeUndefined();
  });

  it('can still cancel the run from there, wherever it goes on', async () => {
    const { old, run, servers } = await atWork(untilAborted);
    await soon(old.app.stop());
    expect(await soon(run.cancel())).toBe(true);
    expect(await old.app.cancel('r')).toBe(false);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(['go', 'draft', 'run.cancelled']);
  });

  it('is told so by app.run, and by a start that comes too late', async () => {
    const servers = deployment();
    const { app } = await servers.start(staff('old', untilAborted));
    const answer = app
      .run(Go.make({}), { until: Done, contextId, runId: 'r' })
      .catch((error: unknown) => error);
    await untilLogged(servers, ['go', 'draft']);
    const stopped = app.stop();
    const late = await app.start(Go.make({})).catch((error: unknown) => error);
    await soon(stopped);
    expect(await answer).toEqual(error);
    expect(late).toMatchObject({
      name: 'NetworkStoppedError',
      goesOnElsewhere: false,
      message: 'The network was stopped and starts no new runs',
    });
  });

  it.each([
    'at once',
    'while it stops',
    'later',
  ])('gets a stream that ends without an end of the run, and goes on in the next process: %s', async (when) => {
    const servers = deployment();
    const old = await servers.start(staff('old', untilAborted));
    const next = await servers.start(staff('new', () => wait(5 * SECOND)));
    const page = open(old.app, {}, 'r');
    await waitUntil(() => expect(page.names()).toEqual(['go', 'draft']));
    const stopped = old.app.stop();
    // Whoever asks the one that stops gets an answer that is over as soon as that has stopped.
    const early =
      when === 'while it stops'
        ? open(old.app, { 'last-event-id': page.lastEventId() })
        : undefined;
    await soon(stopped);
    await soon(page.done);
    expect(page.names()).toEqual(['go', 'draft']);
    if (early) {
      await soon(early.done);
      expect(early.names()).toEqual([]);
    }
    if (when === 'later') await untilRunEnds(servers);

    const back = open(next.app, { 'last-event-id': page.lastEventId() });
    await soon(back.done);
    expect(back.names()).toEqual(['m4trix:run.recovered', 'done', 'm4trix:run.completed']);
  });
});

describe('what is said of the run in the process that stops', () => {
  it('is nothing in the log and in the metrics, whatever its agents throw', async () => {
    const metrics: string[] = [];
    const { servers, old } = await atWork(
      (context) =>
        untilAborted(context).catch(() => {
          throw new Error('the connection was closed');
        }),
      { onMetric: ({ name }) => void metrics.push(name) },
    );
    await soon(old.app.stop());
    expect(metrics.filter((name) => name.startsWith('m4trix.run.'))).toEqual([]);
    expect(old.error).not.toHaveBeenCalled();
    expect(old.warn).not.toHaveBeenCalled();
    await untilRunEnds(servers);
    expect(metrics).toContain('m4trix.run.duration_ms');
  });

  it('is that it was cancelled here and goes on elsewhere in a trace, before others have it', async () => {
    const steps: string[] = [];
    const ends: Array<{ error: unknown; options: NetworkTraceEndOptions | undefined }> = [];
    const slowly = () => new Promise<void>((resolve) => setTimeout(resolve, 300));
    const networkTracer: NetworkTracer = {
      ...noopNetworkTracer,
      onAgentInvokeStart: async ({ trigger }) => noopRunTraceScope(trigger.meta),
      onAgentInvokeEnd: async (_scope, error, options) => {
        if (error) ends.push({ error, options });
      },
      onRunEnd: async (_run, error, options) => {
        await slowly();
        ends.push({ error, options });
        steps.push('run ended');
      },
      flush: async () => {
        await slowly();
        steps.push('flushed');
      },
    };
    const servers = deployment();
    const old = await servers.start(staff('old', untilAborted), {
      networkTracer,
      dieAt: ({ name }) => {
        if (name === 'runs.releaseRun') steps.push('given up');
        return undefined;
      },
    });
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await untilLogged(servers, ['go', 'draft']);
    await soon(old.app.stop());
    expect(steps).toEqual(['run ended', 'flushed', 'given up']);
    expect(ends).toEqual([
      { error, options: { status: 'cancelled' } },
      { error, options: { status: 'cancelled', goesOnElsewhere: true } },
    ]);

    const onRunStart = vi.fn(async () => {});
    await servers.start(staff('new'), { networkTracer: { ...noopNetworkTracer, onRunStart } });
    await untilRunEnds(servers);
    expect(onRunStart).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: 'r', resumed: true }),
    );
  });
});
