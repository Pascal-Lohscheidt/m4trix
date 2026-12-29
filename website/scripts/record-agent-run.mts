/**
 * Runs the incident-triage network of `content/snippets/concepts/incident-triage.mts` and records
 * every published event and agent invocation. The landing page shows the code of that file and
 * replays the recording, so both are the real library rather than a hand-written animation.
 *
 *   pnpm --filter website record:agents
 *
 * The model calls and the on-call tools are mocked with fixed delays: they are layers of the
 * network. Everything else (channels, fan-out, the aggregator, `ask`, the run's end) is the real
 * runtime. tsx runs this file with `content/snippets/tsconfig.json`, which maps `@m4trix/core` to
 * core's source.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isRunEndEnvelope,
  type NetworkLogger,
  type NetworkTracer,
  noopRunTraceScope,
  type RunTraceScope,
} from '@m4trix/core';
// Core exports the builder as a type only: this is the class itself, from the same source.
import { AgentNetworkBuilder } from '../../packages/core/src/matrix/agent-network/agent-network.js';

const WEBSITE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = resolve(WEBSITE, 'content/snippets/concepts/incident-triage.mts');
const OUT = resolve(WEBSITE, 'src/data/agent-run.json');

/* ─── Scenario ───────────────────────────────────────────────────────── */

const PROMPT = 'Checkout p95 jumped after the 14:02 deploy. What happened?';

type Area = 'logs' | 'metrics' | 'deploys';
const AREAS: Area[] = ['logs', 'metrics', 'deploys'];

const INVESTIGATIONS: Record<
  Area,
  { step: string; question: string; lookupMs: number; queryMs: number; summary: string }
> = {
  logs: {
    step: 'Search checkout errors since 14:02',
    question: 'Errors on the checkout path since 14:02?',
    lookupMs: 700,
    queryMs: 500,
    summary: '312 timeouts from the card API client since 14:03',
  },
  metrics: {
    step: 'Compare p95 before and after the deploy',
    question: 'How did checkout latency change?',
    lookupMs: 900,
    queryMs: 650,
    summary: 'Checkout p95 went from 180 ms to 2.4 s at 14:03',
  },
  deploys: {
    step: 'Diff deploy 4f2a1c',
    question: 'What changed in the 14:02 deploy?',
    lookupMs: 1300,
    queryMs: 550,
    summary: 'Deploy 4f2a1c wraps the card API client in a retry loop',
  },
};

const ANSWERS = {
  approved:
    'Rolled back 4f2a1c. The new retry loop tripled calls to the card API, so requests queued behind timeouts. p95 should drop back to about 180 ms within a few minutes.',
  denied:
    'Rollback skipped. The retry loop in 4f2a1c triples calls to the card API, so p95 stays near 2.4 s until the loop is capped or the deploy is reverted.',
};

/* ─── Recording ──────────────────────────────────────────────────────── */

type RecordedEvent = {
  i: number;
  t: number;
  name: string;
  channels: string[];
  by: string;
  /** Hops from the start event (`meta.depth`). */
  depth: number;
  /** Index of the event that caused this one (`meta.causationId`), or -1. */
  cause: number;
  payload: unknown;
};

/** A mocked model call. */
type RecordedSpan = { lane: string; name: string; start: number; end: number };

type RecordedInvocation = {
  lane: string;
  channel: string;
  trigger: number;
  start: number;
  end: number;
};

class Recording {
  readonly events: RecordedEvent[] = [];
  readonly byEventId = new Map<string, RecordedEvent>();
  readonly invocations: RecordedInvocation[] = [];
  readonly spans: RecordedSpan[] = [];
  private readonly t0 = performance.now();
  now = () => Math.round(performance.now() - this.t0);
}

let recording = new Recording();
const open = new Map<RunTraceScope, RecordedInvocation>();

const tracer: NetworkTracer = {
  onRunStart: async () => {},
  onRunEnd: async () => {},
  onEventPublish: async ({ channel, name, meta, payload }) => {
    const { events, byEventId, now } = recording;
    const eventId = meta.eventId ?? '';
    const existing = byEventId.get(eventId);
    if (existing) {
      existing.channels.push(channel);
      return;
    }
    const event: RecordedEvent = {
      i: events.length,
      t: now(),
      name,
      channels: [channel],
      // Events without an agent are the runtime's own (m4trix:*) or come from outside.
      by: meta.agentId ?? (name.startsWith('m4trix:') ? 'network' : 'you'),
      depth: meta.depth ?? 0,
      cause: (meta.causationId ? byEventId.get(meta.causationId)?.i : undefined) ?? -1,
      payload,
    };
    events.push(event);
    byEventId.set(eventId, event);
  },
  onAgentInvokeStart: async ({ agentId, channel, trigger }) => {
    const scope = noopRunTraceScope(trigger.meta);
    open.set(scope, {
      lane: agentId,
      channel: channel ?? '',
      trigger: recording.byEventId.get(trigger.meta.eventId ?? '')?.i ?? -1,
      start: recording.now(),
      end: recording.now(),
    });
    return scope;
  },
  onAgentInvokeEnd: async (scope) => {
    const invocation = open.get(scope);
    if (!invocation) return;
    invocation.end = recording.now();
    recording.invocations.push(invocation);
  },
  flush: async () => {},
};

// Any wiring smell (an event nobody consumes, an agent nobody reaches) fails the recording.
const warnings: string[] = [];
const logger: NetworkLogger = {
  warn: (message) => warnings.push(message),
  error: (message) => warnings.push(message),
};

// The file shows `setup(wire)` without options, as a reader would write it. While it loads, add the
// tracer and the logger as if they had been passed.
const { setup } = AgentNetworkBuilder.prototype;
AgentNetworkBuilder.prototype.setup = function (wire, options) {
  return setup.call(this, wire, { networkTracer: tracer, logger, ...options });
};
const { Answer, ApprovalResolved, Llm, network, Ops, UserMessage } = await import(
  '../content/snippets/concepts/incident-triage.mjs'
);
AgentNetworkBuilder.prototype.setup = setup;
if (warnings.length > 0) throw new Error(`Wiring warnings:\n${warnings.join('\n')}`);

/* ─── Mocks ──────────────────────────────────────────────────────────── */

const think = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A model call of `lane` that takes `ms`. */
async function call<T>(lane: string, name: string, ms: number, result: T): Promise<T> {
  const span = { lane, name, start: recording.now(), end: 0 };
  await think(ms);
  span.end = recording.now();
  recording.spans.push(span);
  return result;
}

const forEachArea = (of: (area: Area) => string) =>
  Object.fromEntries(AREAS.map((area) => [area, of(area)])) as Record<Area, string>;

const lookup = (area: Area) => async () => {
  await think(INVESTIGATIONS[area].lookupMs);
  return INVESTIGATIONS[area].summary;
};

const app = await network.start({
  layers: {
    Llm: Llm.make({
      plan: () =>
        call(
          'triage',
          'plan',
          1000,
          AREAS.map((area) => INVESTIGATIONS[area].step),
        ),
      questions: () =>
        call(
          'triage',
          'questions',
          350,
          forEachArea((area) => INVESTIGATIONS[area].question),
        ),
      query: (area, question) => call(area, 'query', INVESTIGATIONS[area].queryMs, question),
      summarize: (area, result) => call(area, 'summarize', 600, result),
      chooseRollback: () =>
        call('remediator', 'chooseRollback', 1000, {
          deploy: '4f2a1c',
          reason: 'Its retry loop matches the timeouts and the p95 jump.',
        }),
      explain: async function* (_findings, approved) {
        const span = { lane: 'remediator', name: 'explain', start: recording.now(), end: 0 };
        await think(500); // time to first token, then the stream
        const words = ANSWERS[approved ? 'approved' : 'denied'].split(' ');
        for (let i = 0; i < words.length; i += 3) {
          await think(90);
          yield `${i === 0 ? '' : ' '}${words.slice(i, i + 3).join(' ')}`;
        }
        span.end = recording.now();
        recording.spans.push(span);
      },
    }),
    Ops: Ops.make({
      searchLogs: lookup('logs'),
      queryMetrics: lookup('metrics'),
      diffDeploy: lookup('deploys'),
      rollBack: async () => {
        await think(650);
      },
    }),
  },
});

/* ─── Two runs: approved and denied ──────────────────────────────────── */

async function record(approved: boolean) {
  recording = new Recording();
  const current = recording;

  const run = await app.start(UserMessage.make({ text: PROMPT }));
  let ended: string | undefined;
  for await (const event of run.events()) {
    if (event.name === 'approval-requested') {
      await think(900); // the person reads the card in the browser
      await app.reply(event.meta, ApprovalResolved.make({ approved }));
    }
    if (isRunEndEnvelope(event)) ended = event.name;
  }
  await think(80); // the last invocations end

  if (ended !== 'm4trix:run.completed') throw new Error(`The run ended with ${ended}.`);
  if (current.events.at(-2)?.name !== Answer.name) throw new Error('The run has no answer.');
  if (warnings.length > 0) throw new Error(`Runtime warnings:\n${warnings.join('\n')}`);

  const { events, invocations, spans } = current;
  return {
    duration: Math.max(...events.map((e) => e.t), ...invocations.map((inv) => inv.end)),
    events,
    spans: spans.sort((a, b) => a.start - b.start),
    // Investigators also wake for the other two areas and return at once; those carry no work.
    invocations: invocations
      .filter((inv) => {
        const area = (events[inv.trigger]?.payload as { area?: string } | undefined)?.area;
        return !(AREAS as string[]).includes(inv.lane) || area === inv.lane;
      })
      .sort((a, b) => a.start - b.start),
  };
}

const approved = await record(true);
const denied = await record(false);
await app.stop();

// The UI swaps branches at the approval request, so both runs must agree up to that point.
const cut = (run: typeof approved) =>
  run.events.slice(0, run.events.findIndex((e) => e.name === 'approval-requested') + 1);
const prefix = (run: typeof approved) =>
  cut(run)
    .map((e) => `${e.by}:${e.name}`)
    .join(',');
if (prefix(approved) !== prefix(denied)) {
  throw new Error('Branches diverge before the approval request; rerun the recording.');
}

/* ─── The code that ran, by region ───────────────────────────────────── */

const code: Record<string, string> = {};
for (const [, name, body] of readFileSync(SOURCE, 'utf8').matchAll(
  /^\/\/ #region (\S+)\n([\s\S]*?)^\/\/ #endregion \1$/gm,
)) {
  // The landing page writes its code without semicolons.
  code[name] = body.trim().replace(/;$/gm, '');
}

writeFileSync(
  OUT,
  `${JSON.stringify({ prompt: PROMPT, code, branches: { approved, denied } }, null, 2)}\n`,
);
console.log(
  `Recorded ${approved.events.length} events (approved, ${approved.duration} ms) and ${denied.events.length} (denied, ${denied.duration} ms), both ending with ${approved.events.at(-1)?.name}, to ${OUT}`,
);
