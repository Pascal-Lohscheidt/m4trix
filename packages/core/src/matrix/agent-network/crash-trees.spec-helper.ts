import { Schema as S } from 'effect';
import { expect } from 'vitest';
import { Agent } from '../agent.js';
import type { Principal } from '../principal.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { letTimePass } from './fake-clock.spec-helper.js';
import type { Random } from './random.spec-helper.js';
import { type Deployment, deployment, type ProcessOptions } from './recovery.spec-helper.js';
import {
  type ChildEndedPayload,
  type ChildStartedPayload,
  isRunEndEnvelope,
  RunLifecycleEvent,
} from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * Trees of runs whose agents do all that a crash may cut in two, and what has to be true of the log
 * of such a tree, whoever wrote it.
 *
 * What the agents do is the same whenever they do it, and nothing of a tree is cut short by another
 * part of it. So a tree without a crash has the same events every time, only their order differs, and
 * the names of who did it: `#...#` in what they say, another one each time that something is done.
 */

/** What an agent does in a run. */
export type Plan = {
  readonly id: string;
  readonly steps: readonly PlanStep[];
  /** All steps at once. */
  readonly isParallel: boolean;
  /** With `rest` its run is over once all that anybody does in it is done; else right then. */
  readonly end: 'rest' | 'answer' | 'throw' | 'complete';
  readonly usage: number;
};
export type PlanStep = { readonly id: string; readonly pause: number } & (
  | {
      /** The `tool` asks, and takes a step of `ctx.once`. */
      readonly do: 'emit' | 'once' | 'ask' | 'tool';
      /** Nobody answers what it asks. */
      readonly fails: boolean;
      /** The call of the tool has an id. */
      readonly isNamed: boolean;
    }
  | { readonly do: 'run' | 'start' | 'abandon' | 'detach'; readonly plan: Plan }
);

let ids = 0;
export function drawPlan(random: Random, level = 0): Plan {
  const id = `${level}-${++ids}`;
  const end = random.oneOf<Plan['end']>([
    'rest',
    'rest',
    'rest',
    'answer',
    'answer',
    'throw',
    'complete',
  ]);
  const steps = Array.from({ length: random.upTo(3) + (level === 0 ? 1 : 0) }, (_, n): PlanStep => {
    const step = { id: `${id}.${n}`, pause: random.upTo(3) * 10 };
    if (level === 2 || random.chance(0.5)) {
      const what = random.oneOf(['emit', 'ask', 'once', 'tool'] as const);
      const how = { fails: random.chance(0.3), isNamed: random.chance(0.5) };
      return { ...step, ...how, do: what };
    }
    // What nobody waits for would be cut short where the run has another end.
    const what =
      end === 'rest'
        ? random.oneOf(['run', 'run', 'start', 'abandon', 'detach'] as const)
        : random.oneOf(['run', 'start'] as const);
    return { ...step, do: what, plan: drawPlan(random, level + 1) };
  });
  return { id, steps, isParallel: random.chance(0.5), end, usage: random.upTo(5) };
}

const Grow = AgentNetworkEvent.of('grow', S.Struct({ plan: S.Unknown }));
const Grown = AgentNetworkEvent.of('grown', S.Struct({ id: S.String, by: S.String }));
const Question = AgentNetworkEvent.of('question', S.Struct({ id: S.String, fails: S.Boolean }));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ id: S.String, by: S.String }));
/** What came of a step. Somebody listens to it when `isHeard`. */
const Did = AgentNetworkEvent.of(
  'did',
  S.Struct({ id: S.String, value: S.String, isHeard: S.Boolean }),
);
const Seen = AgentNetworkEvent.of('seen', S.Struct({ id: S.String }));
const Rang = AgentNetworkEvent.of('rang', S.Struct({ id: S.String, status: S.String }));

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));
/** The end of the conversations of runs whose end nobody has to be told of. */
const QUIET = '~';
const PRINCIPAL: Principal = { id: 'ada', claims: { plan: 'gold' } };
export const ROOT = { runId: 'root', contextId: 'root' };

/** What was done by all processes besides what the store has. */
type Deeds = {
  names: number;
  /** The keys that the steps of `ctx.once` got, and what they returned. */
  readonly once: Map<string, { readonly keys: Set<string>; readonly results: string[] }>;
  /** What was wrong where nobody else would hear of it. */
  readonly wrong: string[];
};

const agentsOf = (process: string, deeds: Deeds) => {
  const by = (): string => `#${process}:${++deeds.names}#`;
  const onceIn = async (
    id: string,
    once: <T>(key: string, fn: (c: { idempotencyKey: string }) => Promise<T>) => Promise<T>,
  ): Promise<string> =>
    once(id, async ({ idempotencyKey }) => {
      const known = deeds.once.get(id) ?? { keys: new Set(), results: [] };
      deeds.once.set(id, known);
      known.keys.add(idempotencyKey);
      await sleep(5);
      const result = by();
      known.results.push(result);
      return result;
    });
  const errorOf = (error: Error): string => `error: ${error.message}`;

  const check = Tool.of({ name: 'check', description: 'Asks, and does something once' })
    .input(S.Struct({ id: S.String, fails: S.Boolean }))
    .output(S.String)
    .emits([Question, Seen])
    .define(async ({ input: { id, fails }, ask, emit, once }) => {
      const reply = await ask(Question.make({ id, fails }), Reply).then(({ by }) => by, errorOf);
      emit(Seen.make({ id: `${id} (tool)` }));
      return `${reply} ${await onceIn(id, once)}`;
    });
  const node = Agent.of('node')
    .listensTo([Grow])
    .emits([Grow, Grown, Question, Did, Seen])
    .tools([check])
    .logic(async (context) => {
      const { triggerEvent, principal, run, start, ask, tools, once, emit } = context;
      const plan = triggerEvent.payload.plan as Plan;
      const isHeard = plan.end === 'rest';
      if ((principal?.claims as { plan?: string } | undefined)?.plan !== 'gold')
        deeds.wrong.push(`${plan.id}: no claims`);
      const child = ({ plan }: Extract<PlanStep, { plan: Plan }>) => ({
        event: Grow.make({ plan }),
        contextId: `${plan.id}${isHeard ? '' : QUIET}`,
        ...(plan.end !== 'rest' && { until: Grown }),
      });
      const outcomeOfStep = async (step: PlanStep): Promise<string> => {
        switch (step.do) {
          case 'emit':
            return 'nothing';
          case 'once':
            return onceIn(step.id, once);
          case 'ask': {
            const { id, fails } = step;
            return ask(Question.make({ id, fails }), Reply).then(({ by }) => by, errorOf);
          }
          case 'tool': {
            const { id, fails, isNamed } = step;
            const options = isNamed ? { toolCallId: `call ${id}` } : undefined;
            return tools.get(check).execute({ id, fails }, options);
          }
          case 'run': {
            const { event, contextId } = child(step);
            return run(event, { contextId, until: Grown }).then(({ by }) => by, errorOf);
          }
          case 'start':
          case 'abandon': {
            const { event, ...options } = child(step);
            const handle = await start(event, options);
            return step.do === 'start' ? (await handle.outcome()).status : 'begun';
          }
          case 'detach': {
            const { event, ...options } = child(step);
            await start(event, { ...options, detached: true });
            return 'begun';
          }
        }
      };
      const take = async (step: PlanStep): Promise<void> => {
        await sleep(step.pause);
        emit(Did.make({ id: step.id, value: await outcomeOfStep(step), isHeard }));
      };
      if (plan.isParallel) await Promise.all(plan.steps.map(take));
      else for (const step of plan.steps) await take(step);
      context.reportUsage({ inputTokens: plan.usage });
      if (plan.end === 'throw') throw new Error(`${plan.id} fails`);
      if (plan.end === 'complete') context.complete();
      if (plan.end === 'answer') emit(Grown.make({ id: plan.id, by: by() }));
    });
  const helper = Agent.of('helper')
    .listensTo([Question])
    .emits([Reply])
    .parallel(3)
    .concurrency(2)
    .logic(async ({ triggerEvent: { payload }, emit }) => {
      await sleep(15);
      if (payload.fails) throw new Error(`no reply to ${payload.id}`);
      emit(Reply.make({ id: payload.id, by: by() }));
    });
  const listener = Agent.of('listener')
    .listensTo([Did, ChildRunEnded])
    .emits([Seen, Rang])
    .logic(async ({ triggerEvent, emit }) => {
      if (triggerEvent.name === 'did') {
        const { id, isHeard } = triggerEvent.payload;
        if (isHeard) emit(Seen.make({ id }));
        return;
      }
      const { contextId, status } = triggerEvent.payload;
      if (!contextId.endsWith(QUIET)) emit(Rang.make({ id: contextId, status }));
    });
  return [node, helper, listener];
};

const LEASE = 1_000;
const TICK = 50;

/** Processes that grow one tree, and all that they have stored, in its order. */
export function createForest(random: Random) {
  const stored: StoredEvent[] = [];
  const deeds: Deeds = { names: 0, once: new Map(), wrong: [] };
  const store = onEachWrite(createInMemoryNetworkStore({ durable: true }), async (event, goOn) => {
    if (random.chance(0.3)) await sleep(random.upTo(3) * 5);
    if (!(await goOn())) return;
    // Who had no answer writes it once more, and the store knows that it has it.
    const isKnown = stored.some(({ meta }) => meta.eventId === event.meta.eventId);
    if (!isKnown) stored.push(event);
  });
  const servers: Deployment = deployment(store);
  // Others hear of the end of a run at once, or when much else has happened.
  const idleTimeout = random.oneOf([1, 500]);
  let processes = 0;
  /** The runs that the log knows of, detached ones as well. */
  const runs = (): Array<{ runId: string; contextId: string }> => {
    const contexts = new Map(stored.map(({ meta }) => [meta.runId, meta.contextId]));
    return [...contexts].map(([runId, contextId]) => ({ runId, contextId }));
  };
  const isOver = async (): Promise<boolean> => {
    const records = await Promise.all(
      runs().map(({ runId, contextId }) => servers.record(runId, contextId, PRINCIPAL.id)),
    );
    return records.length > 0 && records.every((record) => record?.open === false);
  };
  return {
    stored,
    deeds,
    start: ({ start, ...options }: ProcessOptions = {}) =>
      servers.start(agentsOf(`p${++processes}`, deeds), {
        lease: LEASE,
        ...options,
        start: {
          maxEvents: 10_000,
          // For runs that are at rest although somebody waits for their answer.
          idleTimeout,
          ...start,
          recovery: { poll: 200, maxAttempts: 1_000, principal: async () => PRINCIPAL },
        },
      }),
    /** What the store has of it. */
    conversation: (contextId: string) => servers.events(contextId, PRINCIPAL.id),
    record: (runId: string, contextId: string) => servers.record(runId, contextId, PRINCIPAL.id),
    /**
     * Resolves once every run is over, and none has begun for longer than a lease. Calls `tend` every
     * now and then until then.
     */
    over: async (tend: () => Promise<void> | void = () => {}): Promise<void> => {
      for (let quiet = 0, left = 5_000; quiet < 3 * LEASE; left--) {
        if (left === 0) throw new Error('the runs do not come to an end');
        await letTimePass(sleep(TICK), 10);
        quiet = (await isOver()) ? quiet + TICK : 0;
        await tend();
      }
    },
  };
}
export type Forest = ReturnType<typeof createForest>;
export type Server = Awaited<ReturnType<Forest['start']>>;

/** Has `server` begin a tree that grows as `plan` says. It may die before it can say that it has. */
export function plant({ app }: Server, plan: Plan): void {
  const options = { ...ROOT, principal: PRINCIPAL, ...(plan.end !== 'rest' && { until: Grown }) };
  app.start(Grow.make({ plan }), options).catch(() => {});
}

type Of<T> = Omit<StoredEvent, 'payload'> & { readonly payload: T };
const payloadOf = <T>(event: StoredEvent): T => (event as Of<T>).payload;
const idIn = (event: StoredEvent): string => payloadOf<{ id: string }>(event).id;

/** What there is to know of the log of a tree. */
function readTree(stored: readonly StoredEvent[]) {
  const byRun = new Map<string, StoredEvent[]>();
  for (const event of stored) {
    byRun.set(event.meta.runId, [...(byRun.get(event.meta.runId) ?? []), event]);
  }
  /** The id of the plan that a run follows; `undefined` for one that only tells of the end of another. */
  const planOf = (runId: string): string | undefined => {
    const first = byRun.get(runId)?.[0];
    return first?.name === 'grow' ? payloadOf<{ plan: Plan }>(first).plan.id : undefined;
  };
  return { byRun, planOf };
}

/**
 * All that happened in a tree, as texts, in no order: the same ones whenever the same plan is
 * followed, as many processes as it takes.
 */
export function summaryOf(stored: readonly StoredEvent[]): string[] {
  const { planOf } = readTree(stored);
  const anonymous = (text: string): string =>
    text.replace(/#[^#]+#/g, '#').replace(/\b\d+ms\b/g, 'a while');
  return stored
    .flatMap((event): string[] => {
      const { name, meta } = event;
      const payload = payloadOf<Record<string, unknown>>(event);
      const plan = planOf(meta.runId);
      switch (name) {
        case RunLifecycleEvent.recovered:
          return [];
        case RunLifecycleEvent.childStarted:
        case RunLifecycleEvent.childEnded: {
          const { runId, status = '' } = payload as ChildEndedPayload;
          return [`${name} ${planOf(runId)} ${status}`];
        }
        case 'grow':
          return [`grow ${plan}`];
        default:
          if (!isRunEndEnvelope(event)) return [anonymous(`${name} ${JSON.stringify(payload)}`)];
          // The report of a detached run may have begun a run of its own, or not.
          if (plan === undefined) return [];
          return [anonymous(`${name} ${plan} ${JSON.stringify({ ...payload, usage: undefined })}`)];
      }
    })
    .sort();
}

/** How many tokens each run has used in all, by its plan, with the runs that were begun in it. */
export function usageOf(stored: readonly StoredEvent[]): Record<string, number> {
  const { planOf } = readTree(stored);
  return Object.fromEntries(
    stored.filter(isRunEndEnvelope).flatMap(({ meta, payload }) => {
      const plan = planOf(meta.runId);
      return plan === undefined ? [] : [[plan, payload.usage?.totalTokens ?? 0]];
    }),
  );
}

/**
 * Whether a run without a crash could have written the log of the tree that follows `plan`:
 *
 * - no event is there twice, and what an agent did is there once, whatever it is known by;
 * - what caused an event comes before it, and what an agent does one after the other is in that order;
 * - each run begins once, and has one end, after which nothing comes;
 * - its parent says once that it began, before anything happens in it, and once how it ended, after
 *   that;
 * - what an agent went on with is the first answer that there was: of an `ask`, of a run, of a step of
 *   `ctx.once`, which is known to the outside by one key, whoever takes it;
 * - an agent has the claims of the principal in every process.
 *
 * That nothing is missing is for `summaryOf` to say.
 */
export async function expectWhole(
  { stored, deeds, conversation }: Forest,
  plan: Plan,
): Promise<void> {
  const { byRun, planOf } = readTree(stored);
  const idsOf = (events: readonly StoredEvent[]) => events.map(({ meta }) => meta.eventId);
  for (const contextId of new Set(stored.map(({ meta }) => meta.contextId))) {
    const own = stored.filter(({ meta }) => meta.contextId === contextId);
    expect(idsOf(await conversation(contextId)), contextId).toEqual(idsOf(own));
  }
  const placeOf = new Map(stored.map(({ meta }, i) => [meta.eventId, i]));
  const at = (event: StoredEvent | undefined): number => placeOf.get(event?.meta.eventId) ?? -1;
  const named = stored
    .filter(({ name }) => ['did', 'seen', 'rang', 'grown', 'question', 'reply'].includes(name))
    .map((event) => `${event.name} ${idIn(event)}`);
  expect(
    named.filter((name, i) => named.indexOf(name) !== i),
    'done twice',
  ).toEqual([]);

  for (const event of stored) {
    const { causationId } = event.meta;
    if (causationId === undefined) continue;
    expect(at(event), `${event.name} after its cause`).toBeGreaterThan(
      placeOf.get(causationId) ?? Number.POSITIVE_INFINITY,
    );
  }

  const plans = new Map<string, string>();
  for (const [runId, own] of byRun) {
    const ends = own.filter(isRunEndEnvelope);
    expect(ends, `ends of ${planOf(runId)}`).toHaveLength(1);
    expect(own.at(-1), `the last event of ${planOf(runId)}`).toBe(ends[0]);
    const id = planOf(runId);
    if (id === undefined) continue;
    expect(plans.has(id), `${id} begun twice`).toBe(false);
    plans.set(id, runId);
    if (runId === ROOT.runId) continue;
    const said = (name: string): StoredEvent[] =>
      stored.filter(
        (event) => event.name === name && payloadOf<ChildStartedPayload>(event).runId === runId,
      );
    const { childStarted, childEnded } = RunLifecycleEvent;
    const [started, ended] = [said(childStarted), said(childEnded)];
    expect([started.length, ended.length], `${id}, as others say`).toEqual([1, 1]);
    // A detached one goes on in a conversation of its own, whatever becomes of who began it.
    if (!payloadOf<ChildStartedPayload>(started[0] as StoredEvent).detached) {
      // It is stored before anybody says so: else nobody would find it after a crash.
      const happened = own.find(
        ({ name }) => name !== 'grow' && name !== RunLifecycleEvent.recovered,
      );
      expect(at(started[0]), `${id} is introduced`).toBeLessThan(at(happened));
      // After all that happened in it. Its end itself may take the store longer than others wait.
      expect(at(ended[0]), `${id} is told of`).toBeGreaterThan(at(own.at(-2)));
    }
    const { status, usage, error } = payloadOf<ChildEndedPayload>(ended[0] as StoredEvent);
    const last = payloadOf<Partial<ChildEndedPayload>>(ends[0] as StoredEvent);
    expect(`m4trix:run.${status}`, id).toBe(ends[0]?.name);
    expect({ usage, error }, id).toEqual({ usage: last.usage, error: last.error });
  }

  const find = (name: string, id: string): StoredEvent | undefined =>
    stored.find((event) => event.name === name && idIn(event) === id);
  const saidIn = (name: string, id: string): string | undefined => {
    const event = find(name, id);
    return event && payloadOf<{ by: string }>(event).by;
  };
  const onceOf = (id: string): string | undefined => {
    const { keys, results } = deeds.once.get(id) ?? { keys: new Set(), results: [] };
    expect(keys.size, `keys of ${id}`).toBe(1);
    const did = find('did', id);
    const value = did && payloadOf<{ value: string }>(did).value;
    return results.find((result) => value?.endsWith(result));
  };
  const expectSteps = ({ steps, isParallel }: Plan): void => {
    const places = steps.map(({ id }) => at(find('did', id)));
    if (!isParallel) expect(places, 'steps in turn').toEqual([...places].sort((a, b) => a - b));
    for (const step of steps) {
      const did = find('did', step.id);
      const value = did && payloadOf<{ value: string }>(did).value;
      const reply = (): string =>
        saidIn('reply', step.id) ??
        `error: Agent "helper" failed on "question": no reply to ${step.id}`;
      if (step.do === 'ask') expect(value, step.id).toBe(reply());
      if (step.do === 'once') expect(value, step.id).toBe(onceOf(step.id));
      if (step.do === 'tool') expect(value, step.id).toBe(`${reply()} ${onceOf(step.id)}`);
      if (step.do === 'run' && step.plan.end === 'answer') {
        expect(value, step.id).toBe(saidIn('grown', step.plan.id));
      }
      if ('plan' in step) expectSteps(step.plan);
    }
  };
  expectSteps(plan);
  const keys = [...deeds.once.values()].flatMap(({ keys }) => [...keys]);
  expect(new Set(keys).size, 'keys of their own').toBe(keys.length);
  expect(deeds.wrong).toEqual([]);
}
