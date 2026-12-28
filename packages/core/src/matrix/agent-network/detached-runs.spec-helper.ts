import { Schema as S } from 'effect';
import { expect, type Mock, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './plane-internals.js';
import type { ChildRunOptions, RunHandle } from './run-options.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import { createTalk } from './when-busy.spec-helper.js';

export const Order = AgentNetworkEvent.of('order', S.Struct({ job: S.String }));
export const Ordered = AgentNetworkEvent.of('ordered', S.Struct({ job: S.String }));
export const Build = AgentNetworkEvent.of('build', S.Struct({ job: S.String }));
export const Built = AgentNetworkEvent.of('built', S.Struct({ job: S.String }));
export const Rang = AgentNetworkEvent.of('rang', S.Struct({ text: S.String }));

export const order = (job: string) => Order.make({ job });
export const build = (job: string) => Build.make({ job });

/** Doors by name: `await doors.pass('a')` goes on once somebody has called `doors.open('a')`. */
export const createDoors = () => {
  const doors = new Map<string, { readonly opened: Promise<void>; readonly open: () => void }>();
  const reached: string[] = [];
  const doorOf = (name: string) => {
    let door = doors.get(name);
    if (!door) {
      let open = (): void => {};
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      door = { opened, open: () => open() };
      doors.set(name, door);
    }
    return door;
  };
  return {
    reached,
    pass: (name: string, signal?: AbortSignal): Promise<void> => {
      reached.push(name);
      const stopped = new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        signal?.addEventListener('abort', () => resolve());
      });
      return Promise.race([doorOf(name).opened, stopped]);
    },
    open: (name: string): void => doorOf(name).open(),
    reach: (name: string) => vi.waitFor(() => expect(reached).toContain(name)),
  };
};

type TalkOptions = NonNullable<Parameters<typeof createTalk>[0]>;
type Options = Omit<TalkOptions, 'agents'> & {
  readonly start?: NetworkStartOptions;
  /** How the clerk begins a build. */
  readonly how?: ChildRunOptions;
  /** Whether an agent is told when a build is over. Default `true`. */
  readonly hasBell?: boolean;
  readonly agents?: TalkOptions['agents'];
};

/**
 * A talk with a clerk, who begins a detached build for each `order`, a builder that is done once its
 * door is open, and a bell that says `rang` when a build is over.
 */
export const createWorkshop = async ({
  start,
  how,
  hasBell = true,
  agents = [],
  ...options
}: Options = {}) => {
  const doors = createDoors();
  /** The builds the clerk has begun, by job. */
  const builds = new Map<string, RunHandle>();
  const clerk = Agent.of('clerk')
    .listensTo([Order])
    .emits([Build, Ordered])
    .logic(async ({ triggerEvent, start, emit }) => {
      const { job } = triggerEvent.payload;
      builds.set(job, await start(build(job), { until: Built, detached: true, ...how }));
      emit(Ordered.make({ job }));
    });
  const builder = Agent.of('builder')
    .listensTo([Build])
    .emits([Built])
    .logic(async ({ triggerEvent, emit, signal }) => {
      const { job } = triggerEvent.payload;
      await doors.pass(job, signal);
      if (signal.aborted) return;
      if (job.startsWith('bad')) throw new Error(`cannot build ${job}`);
      emit(Built.make({ job }));
    });
  const bell = Agent.of('bell')
    .listensTo([ChildRunEnded])
    .emits([Rang])
    .logic(async ({ triggerEvent, emit }) => {
      const { status, result, event } = triggerEvent.payload;
      const about = result ? Built.decode(result).payload.job : event;
      emit(Rang.make({ text: `${status} ${about}` }));
    });
  const all: ReadonlyArray<AnyAgent | { produce: () => AnyAgent }> = [
    clerk,
    builder,
    ...(hasBell ? [bell] : []),
    ...agents,
  ];
  const logger: { readonly warn: Mock; readonly error: Mock } = { warn: vi.fn(), error: vi.fn() };
  const setup = { logger, ...options.setup };
  const talk = createTalk({ ...options, setup, agents: all });
  const app: RunningNetwork = await talk.network.start(start);
  const inConversation = (contextId: string): Envelope[] =>
    talk.stored.filter(({ meta }) => meta.contextId === contextId);
  return {
    ...talk,
    app,
    doors,
    builds,
    warned: logger.warn,
    failed: logger.error,
    inConversation,
    /** The names of what is stored in the conversation `c`. */
    log: (contextId = 'c') =>
      inConversation(contextId).map(({ name, payload }) => {
        const { text, job } = payload as { readonly text?: string; readonly job?: string };
        return [name.replace('m4trix:', ''), text ?? job].filter(Boolean).join(' ');
      }),
    /** The build of `job`, once the clerk has begun it. */
    buildOf: async (job: string): Promise<RunHandle> => {
      await vi.waitFor(() => expect([...builds.keys()]).toContain(job));
      return builds.get(job) as RunHandle;
    },
    /** All runs are over, and nothing is left of them. */
    expectAllOver: async () => {
      await talk.expectNothingLeft();
      expect(inspectEventPlane(app.plane)).toMatchObject({
        activeRuns: 0,
        mailboxes: 0,
        outboxes: 0,
        pendingEvents: 0,
        childRuns: 0,
      });
    },
  };
};
