import { Schema as S } from 'effect';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { Agent } from '../agent.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { openPage } from '../io/page.spec-helper.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetric } from '../metrics.js';
import { type NetworkTraceEndOptions, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { FAKED, HALF_PAST, letTimePass } from './fake-clock.spec-helper.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import { principalNamespace, type StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';
import { names } from './when-busy.spec-helper.js';

export const Go = AgentNetworkEvent.of('go', S.Struct({}));
export const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
export const Token = AgentNetworkEvent.of('token', S.Struct({ n: S.Number }), { transient: true });
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ at: S.DateFromString }));
export const Dig = AgentNetworkEvent.of('dig', S.Struct({}));

export const contextId = 'chat';
export const key = { namespace: principalNamespace(), contextId };
export const MINUTE = 60_000;

export const soon = <T>(done: Promise<T>): Promise<T> => letTimePass(done, 100);

export function createDoor() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

const stops: Array<() => Promise<void>> = [];
/** Has the app stopped when the test is over (see `useFakeProcesses`). */
export const stopAfterwards = (app: Pick<RunningNetwork, 'stop'>): void => {
  stops.push(() => app.stop());
};

/** To be called once by a spec: time passes when it says so, and nothing is left of its processes. */
export function useFakeProcesses(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [...FAKED], now: HALF_PAST });
  });
  afterEach(async () => {
    for (const stop of stops.splice(0)) await soon(stop());
    // One whose store does not answer tries a few times to say how its runs have ended.
    for (let i = 0; i < 5 && vi.getTimerCount() > 0; i++) {
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    // On a busy machine the last of the work has not come to its end yet.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    vi.useRealTimers();
  });
}

/** A store with a clock of its own, and a process that takes over whatever it can. */
export function sharedStore({ durable = true } = {}) {
  let ahead = 0;
  const clock = { currentTimeMillisUnsafe: () => Date.now() + ahead };
  const store = createInMemoryNetworkStore({ durable, clock });
  const runs = store.runs as RunLedger;
  /** Everybody was silent for longer than their lease. */
  const takeOver = async (): Promise<readonly RunRecord[]> => {
    ahead += MINUTE;
    const leaseMs = 60 * MINUTE;
    return runs.claim({ owner: 'somebody else', leaseMs, network: 'support', limit: 10 });
  };
  let ids = 0;
  const eventOf = (name: string, payload: unknown, runId: string): StoredEvent => ({
    name,
    meta: { runId, contextId, eventId: `other-${++ids}`, ts: Date.now(), depth: 1 },
    payload,
    channels: ['main'],
  });
  return {
    store,
    runs,
    takeOver,
    /** The other process goes on with the run. */
    goOn: (run: RunRecord, name: string, payload: unknown) =>
      store.append(run.key, eventOf(name, payload, run.runId), run),
    /** It ends it. */
    end: async (run: RunRecord, status: 'completed' | 'failed', payload: unknown) => {
      const event = eventOf(`m4trix:run.${status}`, payload, run.runId);
      await runs.close(run, { event, result: { status, payload } });
    },
    stored: async (of = key) => names((await store.readContext(of)).events),
  };
}
type Shared = ReturnType<typeof sharedStore>;

export type Logic = (context: {
  readonly emit: (event: { name: string; payload: unknown }) => void;
  readonly signal: AbortSignal;
  readonly start: (event: { name: string; payload: unknown }, options?: object) => Promise<unknown>;
}) => Promise<void>;

/** A process with one agent, which does what `logic` says with `go`, and another one for `dig`. */
export async function startProcess(
  { store }: Shared,
  logic: Logic,
  {
    digs = async () => {},
    start = { recovery: false },
    ...setup
  }: AgentNetworkSetupOptions & {
    readonly digs?: Logic;
    /** Default: it carries on no run of another process. */
    readonly start?: NetworkStartOptions;
  } = {},
) {
  const error = vi.fn<Required<NetworkLogger>['error']>();
  const warn = vi.fn<Required<NetworkLogger>['warn']>();
  const metrics: NetworkMetric[] = [];
  const traced: Array<Partial<NetworkTraceEndOptions> & { runId: string; error?: Error }> = [];
  const agentOf = (name: string, event: typeof Go | typeof Dig, logic: Logic) =>
    Agent.of(name)
      .listensTo([event])
      .emits([Step, Token, Answer, Dig])
      .logic((context) => logic(context as never));
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      for (const agent of [agentOf('worker', Go, logic), agentOf('digger', Dig, digs)]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    },
    {
      store,
      name: 'support',
      logger: { warn, error },
      onMetric: (metric) => void metrics.push(metric),
      networkTracer: {
        ...noopNetworkTracer,
        onRunEnd: async ({ runId }, failure, info) =>
          void traced.push({ runId, ...info, ...(failure && { error: failure }) }),
      },
      ...setup,
    },
  );
  const app = await network.start(start);
  stopAfterwards(app);
  return { network, app, error, warn, metrics, traced };
}

/** Reads `events` until they end, which may be much later. */
export function listen(events: AsyncIterable<Envelope>) {
  const heard: Envelope[] = [];
  const done = (async () => {
    for await (const event of events) heard.push(event);
  })();
  return { heard, names: () => names(heard), done };
}

/** The stream of a client that begins a run with `go`, or what `headers` say in place of that. */
export function open(
  app: Pick<RunningNetwork, 'expose'>,
  headers: Record<string, string> = {},
  run?: string,
) {
  const api = app.expose(registerSSEStream({ triggerEvents: [Go] }));
  const post = FetchEndpoint.from(api, {
    requestToContextId: () => contextId,
    requestToRunId: () => run,
  }).handler();
  const all = { 'content-type': 'application/json', ...headers };
  return openPage(post, new Request('http://test/', { method: 'POST', headers: all, body: '{}' }));
}

/** A worker that emits, waits until the test lets it go on, and emits more, whatever is said. */
export function stubbornWorker() {
  const door = createDoor();
  const state = { isAborted: false, isDone: false };
  const logic: Logic = async ({ emit, signal }) => {
    signal.addEventListener('abort', () => {
      state.isAborted = true;
    });
    emit(Step.make({ n: 1 }));
    await door.opened;
    emit(Token.make({ n: 1 }));
    emit(Step.make({ n: 2 }));
    emit(Token.make({ n: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    emit(Answer.make({ at: new Date(0) }));
    state.isDone = true;
  };
  return { logic, state, goOn: door.open };
}
