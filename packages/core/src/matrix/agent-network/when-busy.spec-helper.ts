import { Schema as S } from 'effect';
import { expect, type Mock, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetric } from '../metrics.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent, type AgentNetworkEventDef } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { isRunEndEnvelope } from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

export const Say = AgentNetworkEvent.of('say', S.Struct({ text: S.String }));
export const Said = AgentNetworkEvent.of('said', S.Struct({ text: S.String }));
export const say = (text: string) => Say.make({ text });

export const names = (events: ReadonlyArray<{ readonly name: string }>): string[] =>
  events.map(({ name }) => name);

export async function collect(events: AsyncIterable<Envelope>): Promise<Envelope[]> {
  const all: Envelope[] = [];
  for await (const event of events) all.push(event);
  return all;
}

export type TalkOptions = {
  readonly setup?: AgentNetworkSetupOptions;
  /** What the store does before it keeps an event. */
  readonly beforeAppend?: (event: StoredEvent) => Promise<void> | void;
  readonly agents?: ReadonlyArray<AnyAgent | { produce: () => AnyAgent }>;
  /** Whether it has the agent that answers. Default `true`. */
  readonly hasSpeaker?: boolean;
  /** The events that complete a run. Default: none, a run is complete when nothing is left to do. */
  readonly endsOn?: ReadonlyArray<AgentNetworkEventDef<string, S.Constraint>>;
};

/** A network with one agent, which answers each `say` with `said` once the test lets it. */
export function createTalk({
  setup,
  beforeAppend,
  agents = [],
  hasSpeaker = true,
  endsOn = [],
}: TalkOptions = {}) {
  const inner = createInMemoryNetworkStore();
  /** What the store has, over all conversations, in its order. */
  const stored: StoredEvent[] = [];
  const store = onEachWrite(inner, async (event, goOn) => {
    await beforeAppend?.(event);
    if (await goOn()) stored.push(event);
  });
  const doors = new Map<string, { readonly opened: Promise<void>; readonly open: () => void }>();
  let areAllOpen = false;
  const doorOf = (text: string) => {
    let door = doors.get(text);
    if (!door) {
      let open: (() => void) | undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      door = { opened, open: () => open?.() };
      doors.set(text, door);
    }
    return door;
  };
  /** The texts the agent got, in that order. */
  const heard: string[] = [];
  const atWork = new Set<string>();
  const speaker = Agent.of('speaker')
    .listensTo([Say])
    .emits([Said])
    .logic(async ({ triggerEvent, emit, signal }) => {
      const { text } = triggerEvent.payload;
      heard.push(text);
      atWork.add(text);
      const aborted = new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve());
      });
      await Promise.race([areAllOpen ? undefined : doorOf(text).opened, aborted]);
      atWork.delete(text);
      if (!signal.aborted) emit(Said.make({ text }));
    });
  const metrics: NetworkMetric[] = [];
  const warn: Mock<Required<NetworkLogger>['warn']> = vi.fn();
  const error: Mock<Required<NetworkLogger>['error']> = vi.fn();
  /** The ids of the runs the tracer was told of. */
  const traced = { begun: [] as string[], ended: [] as string[] };
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent, endsOn: endOn, proxy }) => {
      mainChannel.proxy(proxy.sse());
      for (const event of endsOn) endOn(event);
      for (const agent of [...(hasSpeaker ? [speaker] : []), ...agents]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    },
    {
      store,
      logger: { warn, error },
      onMetric: (metric) => void metrics.push(metric),
      networkTracer: {
        ...noopNetworkTracer,
        onRunStart: async ({ runId }) => void traced.begun.push(runId),
        onRunEnd: async ({ runId }) => void traced.ended.push(runId),
      },
      ...setup,
    },
  );
  return {
    network,
    store,
    stored,
    heard,
    atWork,
    metrics,
    warn,
    error,
    traced,
    /** Lets the agent answer `text`. */
    release: (text: string) => doorOf(text).open(),
    releaseAll: () => {
      areAllOpen = true;
      for (const door of doors.values()) door.open();
    },
    /** The ids of the runs in the store, in the order they began, each once. */
    runsStored: () => [...new Set(stored.map(({ meta }) => meta.runId))],
    /** At most one run at a time, as the store has it: no two of them alternate. */
    expectOneAtATime: () => {
      const over = new Set<string>();
      let current: string | undefined;
      for (const event of stored) {
        const { runId } = event.meta;
        expect(over, `${event.name} after the end of ${runId}`).not.toContain(runId);
        expect(runId, `${event.name} of ${runId} while ${current} goes on`).toBe(current ?? runId);
        current = isRunEndEnvelope(event) ? undefined : runId;
        if (isRunEndEnvelope(event)) over.add(runId);
      }
      expect(current).toBeUndefined();
    },
    /** Nobody is left: no run going on, open or in line. */
    expectNothingLeft: () =>
      // A run is over a moment before it is gone.
      vi.waitFor(async () => {
        expect([...network.getRunRegistry().all()].map(({ meta }) => meta.runId)).toEqual([]);
        expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
      }),
    /** Nobody reads, or is counted as somebody who may come back. */
    expectNoReaders: () =>
      vi.waitFor(() => expect(network.getRunRegistry().readers.size()).toBe(0)),
  };
}
export type Talk = ReturnType<typeof createTalk>;
