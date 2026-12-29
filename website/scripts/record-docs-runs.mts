/**
 * Records a run of every recordable docs snippet with the real @m4trix/core runtime and writes it
 * to `content/runs/<snippet path without .ts>.json` (a `DocsRun`, see
 * `src/lib/docs/runs/types.ts`). The run player, the network diagram and the walkthrough read
 * those files. Contract: `ops-docs/docs-pilot-spec.md` ("Recordings").
 *
 *   pnpm --filter website docs:record          # (re)write the recordings
 *   pnpm --filter website docs:record:check    # exit 1 when a recording is out of date
 *
 * A snippet is recordable when it exports `scenario` (`{ start: <Event>.make(...) }`) next to its
 * `network` (an `AgentNetwork`) and its agents; other snippets are never loaded. The recorder starts
 * the network, starts a run with `scenario.start` and records it until it ends.
 *
 * Module loading. tsx runs this file with `content/snippets/tsconfig.json`, whose `paths` map
 * `@m4trix/core` to core's source. tsx honours the mapping, but the website package is CommonJS (no
 * `"type": "module"`), so a snippet loaded with `import()` is compiled to CJS and `require`s core,
 * while an `import` from this ES module would load a second, ESM copy: two `AgentNetwork` classes.
 * So snippets and core are all loaded with `require` below, from one module graph, and each
 * snippet's network is checked to be of that core before it runs.
 *
 * Attaching the tracer. The snippets call `AgentNetwork.setup(cb)` without options, `network.start()`
 * takes no tracer, and the recorder must not change their code. While the snippets load, the
 * recorder wraps `AgentNetworkBuilder.prototype.setup` (which `AgentNetwork.setup` and
 * `AgentNetwork.dependsOn(...).setup` both go through) to add its own `networkTracer` and `logger`
 * setup options, exactly as if the snippet had passed them, then restores it. The tracer sees every
 * event with its `meta.agentId`, but not whether it was published with `ask`, so the recorder also
 * wraps the `ask` the runtime hands each registered agent's `invoke`, and the `run` and `start`
 * that begin other runs.
 *
 * Runs begun in the run are recorded with it: one list of events in the order they were published,
 * with `child` on those of such a run.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as CoreModule from '../../packages/core/src/index.js';
import type {
  AgentNetwork,
  AnyAgent,
  Envelope,
  NetworkLogger,
  NetworkTracer,
  RunOutcome,
} from '../../packages/core/src/index.js';
import type * as NetworkModule from '../../packages/core/src/matrix/agent-network/agent-network.js';
import type { DocsRun, DocsRunEvent, DocsRunTopology } from '../src/lib/docs/runs/types.js';

const WEBSITE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SNIPPETS = join(WEBSITE, 'content/snippets');
const RUNS = join(WEBSITE, 'content/runs');
const BIOME = join(WEBSITE, '../node_modules/.bin/biome');
const CHECK = process.argv.includes('--check');
const RUN_TIMEOUT = '10 seconds';
const RUN_ID = 'docs-run';
const RUN_COMPLETED = 'm4trix:run.completed';
const AGENT_ERROR = 'm4trix:agent.error';
const CHILD_STARTED = 'm4trix:child.started';
const CHILD_ENDED = 'm4trix:child.ended';
const RESERVED_PREFIX = 'm4trix:';

/* ─── One module graph ───────────────────────────────────────────────── */

const require = createRequire(import.meta.url);
let coreFile: string;
try {
  coreFile = require.resolve('@m4trix/core');
} catch {
  throw new Error(
    'Cannot resolve @m4trix/core. Run the recorder with the snippets tsconfig: pnpm --filter website docs:record',
  );
}
const core = require(coreFile) as typeof CoreModule;
/** Core exports the builder as a type only: this is the class itself, of the same module graph. */
const { AgentNetworkBuilder } = require(
  join(dirname(coreFile), 'matrix/agent-network/agent-network.ts'),
) as typeof NetworkModule;

/* ─── Recording hooks ────────────────────────────────────────────────── */

type RawEvent = {
  eventId: string;
  runId: string;
  name: string;
  channels: string[];
  /** Agent name (`meta.agentId`); `null` for the scenario and the runtime. */
  by: string | null;
  causationId: string | undefined;
  correlationId: string | undefined;
  /** Published with `ask`: its publisher waits for a reply with its correlation id. */
  awaits: boolean;
  payload: unknown;
  /** Names of the agents invoked with it, in invocation order. */
  deliveries: string[];
};

/** A call of `ask`, `run` or `start` by `agent`, while it handles the event `cause`. */
type Call = {
  how: 'ask' | 'run' | 'start';
  agent: string;
  cause: string | undefined;
  /** Name of the event it is called with. */
  name: string;
  /** What it published: the request of an `ask`, the `m4trix:child.started` of the others. */
  event?: RawEvent;
};

type Recorder = {
  tracer: NetworkTracer;
  logger: NetworkLogger;
  messages: string[];
  events: RawEvent[];
  calls: Call[];
  /** Asks that rejected because `by` failed, in that order. */
  failedAsks: Array<{ call: Call; by: string }>;
};

function createRecorder(): Recorder {
  const recorder: Recorder = {
    tracer: undefined as unknown as NetworkTracer,
    logger: undefined as unknown as NetworkLogger,
    messages: [],
    events: [],
    calls: [],
    failedAsks: [],
  };
  const byEventId = new Map<string, RawEvent>();
  const log = (message: string, data?: unknown) => {
    recorder.messages.push(data === undefined ? message : `${message} ${safeJson(data)}`);
  };
  recorder.logger = { warn: log, error: log };
  recorder.tracer = {
    onRunStart: async () => {},
    onRunEnd: async () => {},
    onEventPublish: async ({ channel, name, meta, payload }) => {
      const eventId = meta.eventId ?? '';
      const known = byEventId.get(eventId);
      if (known) {
        known.channels.push(channel);
        return;
      }
      const event: RawEvent = {
        eventId,
        runId: meta.runId,
        name,
        channels: [channel],
        by: meta.agentId ?? null,
        causationId: meta.causationId,
        correlationId: meta.correlationId,
        awaits: false,
        payload,
        deliveries: [],
      };
      const begun = name === CHILD_STARTED ? (payload as { agentId: string; event: string }) : null;
      const call = recorder.calls.find(
        (it) =>
          !it.event &&
          (it.how === 'ask') === !begun &&
          it.agent === (begun ? begun.agentId : meta.agentId) &&
          it.cause === meta.causationId &&
          it.name === (begun ? begun.event : name),
      );
      if (call) {
        call.event = event;
        event.awaits = call.how === 'ask';
      }
      recorder.events.push(event);
      byEventId.set(eventId, event);
    },
    onAgentInvokeStart: async ({ agentId, trigger }) => {
      byEventId.get(trigger.meta.eventId ?? '')?.deliveries.push(agentId);
      return core.noopRunTraceScope(trigger.meta);
    },
    onAgentInvokeEnd: async () => {},
    flush: async () => {},
  };
  return recorder;
}

/**
 * Wraps the `ask`, `run` and `start` the runtime hands `agent`, so the recorder knows which events
 * wait for a reply, and who waits for the end of a run.
 */
function noteCalls(agent: AnyAgent, recorder: Recorder): () => void {
  const target = agent as Omit<AnyAgent, 'invoke'> & { invoke?: AnyAgent['invoke'] };
  const own = Object.hasOwn(target, 'invoke');
  const previous = agent.invoke;
  const invoke = previous.bind(agent);
  target.invoke = (options?: Record<string, unknown>) => {
    if (!options) return invoke(options);
    const cause = (options.triggerEvent as Envelope | undefined)?.meta.eventId;
    const noted = (how: Call['how']) => {
      const real = options[how];
      if (typeof real !== 'function') return real;
      return async (event: { name: string }, ...rest: unknown[]) => {
        const call: Call = { how, agent: agent.getId(), cause, name: event.name };
        recorder.calls.push(call);
        try {
          return await real(event, ...rest);
        } catch (error) {
          if (error instanceof core.AskFailedError) {
            recorder.failedAsks.push({ call, by: error.agentId });
          }
          throw error;
        }
      };
    };
    return invoke({
      ...options,
      ask: noted('ask'),
      run: noted('run'),
      start: noted('start'),
    });
  };
  return () => {
    if (own) target.invoke = previous;
    else delete target.invoke;
  };
}

/* ─── Snippets ───────────────────────────────────────────────────────── */

function listSnippets(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) return listSnippets(path);
      return entry.endsWith('.ts') && !entry.endsWith('.d.ts') ? [path] : [];
    });
}

const toPosix = (path: string) => path.split(sep).join('/');

type LoadedSnippet = { file: string; rel: string; exports: Record<string, unknown> };

/** True for a snippet to record. Others are not loaded: they may listen on a port, or need a key. */
const isRecordable = (file: string) => /^export const scenario\b/m.test(readFileSync(file, 'utf8'));

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Loads the snippets `files`, giving each network they build a recorder. */
function loadSnippets(files: string[]): {
  snippets: LoadedSnippet[];
  recorders: Map<unknown, Recorder>;
  failures: string[];
} {
  const recorders = new Map<unknown, Recorder>();
  const snippets: LoadedSnippet[] = [];
  const failures: string[] = [];
  const proto = AgentNetworkBuilder.prototype;
  const setup = proto.setup;
  proto.setup = function (this: unknown, callback, options) {
    const recorder = createRecorder();
    const network = setup.call(this as never, callback, {
      ...options,
      networkTracer: recorder.tracer,
      logger: recorder.logger,
    });
    recorders.set(network, recorder);
    return network;
  } as typeof setup;
  try {
    for (const file of files) {
      const rel = toPosix(relative(SNIPPETS, file));
      try {
        snippets.push({ file, rel, exports: require(file) as Record<string, unknown> });
      } catch (error) {
        failures.push(`${rel}: ${messageOf(error)}`);
      }
    }
    return { snippets, recorders, failures };
  } finally {
    proto.setup = setup;
  }
}

/* ─── Source lines ───────────────────────────────────────────────────── */

type SourceIndex = {
  /** Top-level `export const` names in source order. */
  order: string[];
  /** Line span (1-based, inclusive) of each top-level `export const`. */
  spans: Map<string, { from: number; to: number }>;
  /** Export name of each event definition → event name. */
  eventDefs: Map<string, string>;
  lines: string[];
};

function indexSource(source: string): SourceIndex {
  const lines = source.split('\n');
  const starts: Array<{ name: string; line: number }> = [];
  const tops: number[] = [];
  lines.forEach((text, i) => {
    // A new top-level statement: column 0, not the closing of the previous one.
    if (/^[^\s)\]}.]/.test(text)) tops.push(i + 1);
    const match = /^export\s+const\s+([A-Za-z_$][\w$]*)\s*=/.exec(text);
    if (match?.[1]) starts.push({ name: match[1], line: i + 1 });
  });
  const spans = new Map<string, { from: number; to: number }>();
  const eventDefs = new Map<string, string>();
  for (const { name, line } of starts) {
    const next = tops.find((top) => top > line) ?? lines.length + 1;
    spans.set(name, { from: line, to: next - 1 });
    const text = lines.slice(line - 1, next - 1).join('\n');
    const def = /AgentNetworkEvent\s*\.\s*of\(\s*(['"`])([^'"`]+)\1/.exec(text);
    if (def?.[2]) eventDefs.set(name, def[2]);
  }
  return { order: starts.map((s) => s.name), spans, eventDefs, lines };
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 1-based line of the first `pattern` match inside the span of export `name`. */
function lineIn(index: SourceIndex, name: string, pattern: RegExp): number | null {
  const span = index.spans.get(name);
  if (!span) return null;
  const text = index.lines.slice(span.from - 1, span.to).join('\n');
  const match = pattern.exec(text);
  if (!match) return null;
  return span.from + text.slice(0, match.index).split('\n').length - 1;
}

/**
 * The line of `emit(<Def>.make(`, or of `ask`, `run` or `start` (or of a literal event), in the
 * agent's code.
 */
function emitLine(index: SourceIndex, agent: string, event: string): number | null {
  const defs = [...index.eventDefs].filter(([, name]) => name === event).map(([def]) => def);
  const literal = `\\{\\s*name\\s*:\\s*(['"\`])${escapeRegExp(event)}\\1`;
  const made = defs.length > 0 ? `|(?:${defs.map(escapeRegExp).join('|')})\\s*\\.\\s*make\\(` : '';
  return lineIn(index, agent, new RegExp(`\\b(?:emit|ask|run|start)\\(\\s*(?:${literal}${made})`));
}

/* ─── Recording ──────────────────────────────────────────────────────── */

type Scenario = { start: { name: string; payload: unknown } };

function isScenario(value: unknown): value is Scenario {
  const start = (value as { start?: unknown } | null)?.start as
    | { name?: unknown; payload?: unknown }
    | undefined;
  return typeof start === 'object' && start !== null && typeof start.name === 'string';
}

async function record(snippet: LoadedSnippet, recorder: Recorder): Promise<DocsRun> {
  const network = snippet.exports.network as AgentNetwork;
  const scenario = snippet.exports.scenario;
  if (!isScenario(scenario)) {
    throw new Error('`scenario` must be `{ start: <Event>.make(...) }`.');
  }
  const index = indexSource(readFileSync(snippet.file, 'utf8'));

  // Where each agent is in the source: the export that was registered.
  const registrations = [...network.getAgentRegistrations().values()];
  const exportOf = new Map<string, string>();
  for (const name of index.order) {
    const value = snippet.exports[name];
    const reg = registrations.find((r) => r.source === value);
    if (reg) exportOf.set(reg.agent.getId(), name);
  }
  const hidden = registrations.map((r) => r.agent.getId()).filter((name) => !exportOf.has(name));
  if (hidden.length > 0) {
    throw new Error(
      `Export the agents ${hidden.join(', ')}, so the recording can find their code.`,
    );
  }

  // Wiring smells fail the recording (setup logged them to the recorder's logger too).
  const { warnings } = network.validate();
  if (warnings.length > 0) {
    throw new Error(
      `The network's wiring has warnings:\n${warnings.map((w) => `- ${w.message}`).join('\n')}`,
    );
  }
  recorder.messages.length = 0;

  const mainChannel = network.getMainChannel();
  if (!mainChannel) throw new Error('The network has no main channel.');
  const topology: DocsRunTopology = {
    mainChannel: mainChannel.name,
    channels: [...network.getChannels().values()].map((channel) => {
      const events = channel.getEvents().map((event) => event.name);
      return {
        name: channel.name,
        events: events.length > 0 ? events : null,
        proxies: channel.getProxies().map((proxy) => proxy.kind),
      };
    }),
    agents: registrations.map((reg) => {
      const listensTo = reg.agent.getListensTo?.() ?? [];
      const emits = reg.agent.getEmits?.();
      return {
        name: reg.agent.getId(),
        listensTo: listensTo.length > 0 ? listensTo.map((event) => event.name) : null,
        emits: emits ? unique(emits.map((event) => event.name)) : null,
        subscribes: unique(reg.subscribedTo.map((channel) => channel.name)),
        publishesTo: unique(reg.publishesTo.map((channel) => channel.name)),
      };
    }),
    terminalEvents: unique(network.getTerminalEvents().map((terminal) => terminal.name)),
  };

  // The run.
  const restore = registrations.map((reg) => noteCalls(reg.agent, recorder));
  const app = await network.start({ maxDuration: RUN_TIMEOUT });
  let outcome: RunOutcome;
  try {
    const run = await app.start(scenario.start, { runId: RUN_ID, contextId: snippet.rel });
    outcome = await run.outcome();
  } finally {
    await app.stop();
    for (const undo of restore) undo();
  }
  const ended = `${RESERVED_PREFIX}run.${outcome.status}`;

  if (recorder.messages.length > 0) {
    throw new Error(`The network logged:\n${recorder.messages.map((m) => `- ${m}`).join('\n')}`);
  }
  if (ended !== RUN_COMPLETED) {
    throw new Error(`The run ended with ${ended}: ${safeJson(outcome.payload)}`);
  }

  // Runs begun in the run, in the order they began.
  const children = new Map<string, { n: number; contextId: string }>();
  for (const event of recorder.events) {
    if (event.name !== CHILD_STARTED) continue;
    const { runId, contextId } = event.payload as { runId: string; contextId: string };
    children.set(runId, { n: children.size + 1, contextId });
  }
  /** The call of `run` or `start` whose run a `m4trix:child.ended` is about. */
  const beginningOf = (ended: Pick<RawEvent, 'causationId'>): Call | undefined =>
    recorder.calls.find((call) => call.event?.eventId === ended.causationId);

  // Events.
  const indexOf = new Map(recorder.events.map((event, i) => [event.eventId, i]));
  /** Ids the runtime made up, by a name that is the same in every recording. */
  const ids = new Map([
    ...recorder.events.map((event, i) => [event.eventId, `event-${i + 1}`] as const),
    ...[...children].flatMap(([runId, { n, contextId }]) => [
      [runId, `child-run-${n}`] as const,
      [contextId, `child-context-${n}`] as const,
    ]),
  ]);
  const stable = (_key: string, value: unknown): unknown => {
    if (typeof value === 'string') return ids.get(value) ?? value;
    // The meta of an event in a payload (`result` of `m4trix:child.ended`): the time differs.
    if (value !== null && typeof value === 'object' && 'eventId' in value) {
      return { ...value, ts: undefined };
    }
    return value;
  };
  const channelOrder = topology.channels.map((channel) => channel.name);
  /**
   * Who an event is delivered to, from the topology: the runtime enqueues it for every agent
   * subscribed to one of its channels that listens for it (once per agent), in registration
   * order. Runtime `m4trix:*` events go to no agent, but the end of a run begun with `start` to
   * those that listen to it (`ChildRunEnded`). Whether an agent gets to *handle* a delivery
   * before a terminal event closes the run is timing, so it is not recorded; observed invocations
   * are only checked against this.
   */
  const recipientsOf = ({ name, channels, ...event }: RawEvent): string[] => {
    const isRuntime = name.startsWith(RESERVED_PREFIX);
    if (isRuntime && !(name === CHILD_ENDED && beginningOf(event)?.how === 'start')) return [];
    return topology.agents
      .filter(
        (agent) =>
          agent.subscribes.some((channel) => channels.includes(channel)) &&
          (agent.listensTo === null ? !isRuntime : agent.listensTo.includes(name)),
      )
      .map((agent) => agent.name);
  };
  /**
   * The agent an event answers: the first event after an `ask`'s request that carries the
   * request's correlation id and comes from another agent is the reply the requester receives. An
   * agent that fails answers too, and so does the end of a run for the `run` that waits for it.
   */
  const replyTo = new Map<number, string>();
  const failedAsk = new Map<number, Call>();
  recorder.events.forEach((request, r) => {
    if (!request.awaits || request.by === null || request.correlationId === undefined) return;
    const reply = recorder.events.findIndex(
      (event, i) =>
        i > r &&
        event.by !== null &&
        event.by !== request.by &&
        event.correlationId === request.correlationId,
    );
    if (reply >= 0) replyTo.set(reply, request.by);
  });
  const failedAsks = [...recorder.failedAsks];
  recorder.events.forEach((event, i) => {
    if (event.name === CHILD_ENDED) {
      const call = beginningOf(event);
      if (call?.how === 'run') replyTo.set(i, call.agent);
    }
    if (event.name === AGENT_ERROR) {
      const { agentId } = event.payload as { agentId: string };
      const at = failedAsks.findIndex(
        ({ call, by }) => by === agentId && call.event?.runId === event.runId,
      );
      const [failed] = at >= 0 ? failedAsks.splice(at, 1) : [];
      if (!failed) return;
      replyTo.set(i, failed.call.agent);
      failedAsk.set(i, failed.call);
    }
  });
  const events: DocsRunEvent[] = recorder.events.map((raw, i) => {
    let cause = raw.causationId !== undefined ? (indexOf.get(raw.causationId) ?? null) : null;
    const request = failedAsk.get(i)?.event;
    if (request) cause = indexOf.get(request.eventId) ?? null;
    const payload = jsonValue(raw.payload, stable);
    const child = children.get(raw.runId)?.n;
    // A terminal event ends the run: the run-end event is its consequence.
    const reason = payload as { reason?: unknown; event?: unknown } | null;
    if (cause === null && core.isRunEndEnvelope(raw) && reason?.reason === 'terminal-event') {
      const terminal = recorder.events
        .slice(0, i)
        .findLastIndex((e) => e.name === reason.event && e.runId === raw.runId);
      cause = terminal >= 0 ? terminal : null;
    }
    const { by } = raw;
    let line: number | null = null;
    if (by !== null) line = emitLine(index, exportOf.get(by) ?? by, raw.name);
    else if (i === 0)
      line = lineIn(index, 'scenario', /\bstart\s*:/) ?? index.spans.get('scenario')?.from ?? null;
    return {
      i,
      name: raw.name,
      channels: [...raw.channels].sort((a, b) => channelOrder.indexOf(a) - channelOrder.indexOf(b)),
      by,
      cause,
      payload,
      deliveredTo: (() => {
        const recipients = recipientsOf(raw);
        const stray = raw.deliveries.filter((name) => !recipients.includes(name));
        if (stray.length > 0) {
          throw new Error(
            `"${raw.name}" invoked ${stray.join(', ')}, which the topology does not deliver it to.`,
          );
        }
        return recipients;
      })(),
      line,
      ...(replyTo.has(i) ? { replyTo: replyTo.get(i) } : {}),
      ...(child !== undefined ? { child } : {}),
    };
  });

  const id = snippet.rel.replace(/\.ts$/, '');
  // The channel each recipient takes the event from: its first subscribed channel, in channel
  // order, that the event is on (an agent on two of them gets it once).
  const deliveredOn = events.map(
    (event) =>
      new Map(
        event.deliveredTo.map((name) => [
          name,
          event.channels.find((channel) =>
            topology.agents.find((agent) => agent.name === name)?.subscribes.includes(channel),
          ),
        ]),
      ),
  );
  return {
    version: 1,
    id,
    snippet: snippet.rel,
    topology,
    events,
    end: { name: ended },
    walkthrough: walkthrough(topology, events, deliveredOn),
  };
}

/* ─── Walkthrough ────────────────────────────────────────────────────── */

const code = (text: string) => `\`${text}\``;

function list(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function listOr(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

/**
 * One sentence per event: who publishes it where, which agents receive it (and why, for
 * catch-alls), what the channel declares, where it leaves the network and whether it ends the run.
 */
function walkthrough(
  topology: DocsRunTopology,
  events: DocsRunEvent[],
  deliveredOn: Array<Map<string, string | undefined>>,
): string[] {
  const childCount = events.filter((event) => event.name === CHILD_STARTED).length;
  const childRun = (n: number) => (childCount > 1 ? `child run ${n}` : 'the child run');
  /** Which child run an event of the runtime tells about: they are numbered as they begin. */
  const childOf = (i: number) =>
    events.slice(0, i + 1).filter((event) => event.name === CHILD_STARTED).length;
  const agents = new Map(topology.agents.map((agent) => [agent.name, agent]));
  const channels = new Map(topology.channels.map((channel) => [channel.name, channel]));
  const described = new Set<string>();
  const catchAllSeenOn = new Map<string, Set<string>>();
  const pickUp = ['picks it up', 'takes it from there', 'handles it'];
  let pickUps = 0;

  return events.map((event, i) => {
    const on = list(event.channels.map(code));

    if (event.name.startsWith(RESERVED_PREFIX)) {
      const everywhere =
        event.channels.length === topology.channels.length && event.channels.length > 1;
      const where = everywhere ? `on every channel (${on})` : `on ${on}`;
      const waiting = event.replyTo ? code(event.replyTo) : undefined;
      if (event.name === CHILD_STARTED) {
        const { agentId, event: start } = event.payload as { agentId: string; event: string };
        const how = events.some(
          (later) => later.name === CHILD_ENDED && later.cause === i && later.replyTo,
        )
          ? 'run'
          : 'start';
        return `${code(agentId)} calls ${code(how)} with ${code(start)}, and a run of its own begins: the runtime says so with ${code(event.name)} ${where}.`;
      }
      if (event.name === CHILD_ENDED) {
        const { status, result } = event.payload as { status: string; result?: { name: string } };
        const which = childRun(childOf(event.cause ?? i));
        let sentence = `The runtime says with ${code(event.name)} ${where} that ${which} is over (${code(status)})`;
        if (waiting) {
          sentence += result
            ? `; ${waiting}, waiting in ${code('run')}, gets the payload of ${code(result.name)}`
            : `; ${waiting}, waiting in ${code('run')}, gets a ${code('RunEndedError')}`;
        }
        if (event.deliveredTo.length > 0) {
          sentence += `; ${list(event.deliveredTo.map(code))} listens to it (${code('ChildRunEnded')}) and gets it, with ${result ? `${code(result.name)} as its ${code('result')}` : `no ${code('result')}`}`;
        }
        return `${sentence}.`;
      }
      if (event.name === AGENT_ERROR && waiting) {
        const { agentId, trigger } = event.payload as { agentId: string; trigger: string };
        return `${code(agentId)} throws while it handles ${code(trigger)}: ${waiting}, waiting in ${code('ask')}, gets an ${code('AskFailedError')}, the runtime publishes ${code(event.name)} ${where}, and the run goes on.`;
      }
      if (event.child !== undefined) {
        return `The runtime publishes ${code(event.name)} ${where} to close ${childRun(event.child)}.`;
      }
      const catchAlls = topology.agents
        .filter((a) => a.listensTo === null && a.subscribes.some((c) => event.channels.includes(c)))
        .map((a) => code(a.name));
      const ends = event.name.startsWith(`${RESERVED_PREFIX}run.`);
      let sentence = `The runtime ${i > 0 ? 'then ' : ''}publishes ${code(event.name)} ${where}${ends ? ' to close the run' : ''}`;
      if (catchAlls.length > 0) {
        sentence += `; runtime events never invoke agents, so not even ${list(catchAlls)} ${catchAlls.length > 1 ? 'receive' : 'receives'} it`;
      }
      return `${sentence}.`;
    }

    // Who publishes it, and where.
    const previous = events[i - 1];
    let sentence: string;
    if (event.by === null) {
      sentence = `${code(event.name)} is published on ${on} from outside the network`;
    } else if (event.child !== undefined && previous?.name === CHILD_STARTED) {
      sentence = `${childCount > 1 ? 'Child' : 'The child'} run${childCount > 1 ? ` ${event.child}` : ''} begins with ${code(event.name)} on ${on}`;
    } else if (previous?.replyTo === event.by) {
      sentence = `With that reply, ${code(event.by)} emits ${code(event.name)} on ${on}`;
    } else if (previous && previous.by === event.by && previous.cause === event.cause) {
      sentence = `${code(event.by)} then emits ${code(event.name)} on ${on}`;
    } else if (
      event.cause !== null &&
      event.cause === i - 1 &&
      previous?.deliveredTo.includes(event.by)
    ) {
      sentence = `${code(event.by)} receives it and emits ${code(event.name)} on ${on}`;
    } else if (event.cause !== null) {
      sentence = `In response to ${code(events[event.cause]?.name ?? '?')}, ${code(event.by)} emits ${code(event.name)} on ${on}`;
    } else {
      sentence = `${code(event.by)} emits ${code(event.name)} on ${on}`;
    }
    const only = event.channels.length === 1 ? channels.get(event.channels[0] ?? '') : undefined;
    if (only?.events && !described.has(only.name)) {
      described.add(only.name);
      sentence +=
        only.events.length === 1
          ? `, a channel that only carries ${code(only.events[0] ?? '')}`
          : `, a channel declared for ${list(only.events.map(code))}`;
    }

    // A reply goes to the agent waiting for it, whoever subscribes.
    const replyClause = event.replyTo
      ? `${code(event.replyTo)}, waiting in ${code('ask')}, receives it as its reply (same ${code('meta.correlationId')})`
      : undefined;

    // Who receives it.
    const listeners = event.deliveredTo.filter((name) => agents.get(name)?.listensTo !== null);
    const catchAlls = event.deliveredTo.filter((name) => agents.get(name)?.listensTo === null);
    const clauses: string[] = [];
    if (listeners.length > 0) {
      const verb = listeners.length > 1 ? 'each receive a copy' : pickUp[pickUps++ % pickUp.length];
      let clause = `${list(listeners.map(code))} ${verb}`;
      const parts = catchAlls.map((name) => {
        const channel = deliveredOn[i]?.get(name) ?? event.channels[0] ?? '';
        const seen = catchAllSeenOn.get(name) ?? new Set<string>();
        catchAllSeenOn.set(name, seen);
        const first = seen.size === 0;
        const known = seen.has(channel);
        seen.add(channel);
        if (first) {
          return `${code(name)}, which has no ${code('listensTo')} and so takes every event on ${code(channel)}, gets a copy too`;
        }
        if (!known)
          return `${code(name)} gets a copy too because it also subscribes to ${code(channel)}`;
        return `${code(name)}, as a catch-all, gets a copy too`;
      });
      if (parts.length > 0) clause += `, and ${list(parts)}`;
      clauses.push(clause);
    } else if (catchAlls.length > 0) {
      for (const name of catchAlls) {
        const seen = catchAllSeenOn.get(name) ?? new Set<string>();
        catchAllSeenOn.set(name, seen);
        for (const channel of event.channels) seen.add(channel);
      }
      clauses.push(
        `only ${list(catchAlls.map(code))}, which ${catchAlls.length > 1 ? 'have' : 'has'} no ${code('listensTo')}, ${catchAlls.length > 1 ? 'receive' : 'receives'} it`,
      );
    }

    // Where it leaves the network, and whether it ends the run.
    const proxied = event.channels.flatMap((name) =>
      (channels.get(name)?.proxies ?? []).map((kind) => ({ channel: name, kind })),
    );
    const endsRun = events.some(
      (later) => later.i > i && later.cause === i && later.name === RUN_COMPLETED,
    );
    const subscribers = topology.agents.filter((a) =>
      a.subscribes.some((c) => event.channels.includes(c)),
    );
    // The run ends right after a terminal event is delivered, closing every mailbox; whether a
    // recipient still handles it is timing, so say what can happen rather than what did.
    const ends = endsRun
      ? event.deliveredTo.length > 0
        ? `as a terminal event, ends the run, so ${list(event.deliveredTo.map(code))} may not get to handle it before the run closes`
        : event.child !== undefined
          ? `the event this run was begun ${code('until')}, ends it`
          : 'as a terminal event, ends the run'
      : undefined;
    const through =
      proxied.length === 1 && event.channels.length === 1
        ? `its ${code(proxied[0]?.kind ?? '')} proxy`
        : list(proxied.map((p) => `${code(p.channel)}'s ${code(p.kind)} proxy`));
    if (replyClause) clauses.push(replyClause);
    if (event.deliveredTo.length === 0 && replyClause) {
      if (ends) clauses.push(`${code(event.name)}, ${ends}`);
    } else if (event.deliveredTo.length === 0) {
      const nobody =
        subscribers.length > 0
          ? `no agent on ${listOr(event.channels.map(code))} listens for it`
          : `no agent subscribes to ${listOr(event.channels.map(code))}`;
      if (proxied.length > 0) {
        clauses.push(
          `${nobody}, so ${code(event.name)} leaves the network through ${through}${ends ? ` and, ${ends}` : ''}`,
        );
      } else {
        clauses.push(nobody);
        if (ends) clauses.push(`${code(event.name)}, ${ends}`);
      }
    } else {
      const subject = event.deliveredTo.length > 0 ? 'it also' : code(event.name);
      if (proxied.length > 0) {
        clauses.push(
          `${subject} ${event.deliveredTo.length > 0 ? 'streams out' : 'leaves the network'} through ${through}${ends ? ` and, ${ends}` : ''}`,
        );
      } else if (ends) {
        clauses.push(`${code(event.name)}, ${ends}`);
      }
    }

    const text = `${[sentence, ...clauses].join('; ')}.`;
    if (event.child === undefined || previous?.name === CHILD_STARTED) return text;
    return `In ${childRun(event.child)}, ${text.replace(/^In response/, 'in response').replace(/^With that/, 'with that')}`;
  });
}

/* ─── Helpers ────────────────────────────────────────────────────────── */

function unique<T>(items: Iterable<T>): T[] {
  return [...new Set(items)];
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** `value` as plain JSON (what the recording stores), each part of it as `replace` makes it. */
function jsonValue(value: unknown, replace: (key: string, value: unknown) => unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value, replace));
}

/**
 * `value` as 2-space JSON with a trailing newline, formatted by the repo's Biome config, so
 * `biome check --write` leaves recordings as the recorder writes them (and `--check` agrees).
 */
function formatJson(value: unknown, path: string): string {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  return execFileSync(BIOME, ['format', `--stdin-file-path=${path}`], {
    input: json,
    encoding: 'utf8',
  });
}

function listRuns(dir: string): string[] {
  try {
    return readdirSync(dir)
      .sort()
      .flatMap((entry) => {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) return listRuns(path);
        return entry.endsWith('.json') ? [path] : [];
      });
  } catch {
    return [];
  }
}

/* ─── Main ───────────────────────────────────────────────────────────── */

const runFileOf = (file: string) => join(RUNS, relative(SNIPPETS, file).replace(/\.ts$/, '.json'));

const recordable = listSnippets(SNIPPETS).filter(isRecordable);
const { snippets, recorders, failures } = loadSnippets(recordable);
const outdated: string[] = [];

for (const snippet of snippets) {
  const { network } = snippet.exports;
  try {
    if (network === undefined) throw new Error('It exports `scenario` but no `network`.');
    if (!(network instanceof core.AgentNetwork)) {
      throw new Error(
        '`network` is not an AgentNetwork of the core the recorder loaded (a second copy of @m4trix/core?).',
      );
    }
    const recorder = recorders.get(network);
    if (!recorder) throw new Error('`network` was built before the recorder could attach to it.');

    const run = await record(snippet, recorder);
    const out = runFileOf(snippet.file);
    const json = formatJson(run, out);
    const shown = toPosix(relative(WEBSITE, out));
    let current: string | undefined;
    try {
      current = readFileSync(out, 'utf8');
    } catch {
      current = undefined;
    }
    if (CHECK) {
      if (current !== json)
        outdated.push(`${shown} ${current === undefined ? 'is missing' : 'is out of date'}`);
      else console.log(`ok  ${shown}`);
    } else {
      mkdirSync(dirname(out), { recursive: true });
      if (current !== json) writeFileSync(out, json);
      console.log(
        `${current === json ? 'unchanged' : 'wrote'}  ${shown}  (${run.events.length} events, ${run.end.name})`,
      );
    }
  } catch (error) {
    failures.push(`${snippet.rel}: ${messageOf(error)}`);
  }
}

const expected = new Set(recordable.map(runFileOf));
for (const stale of listRuns(RUNS).filter((file) => !expected.has(file))) {
  const shown = toPosix(relative(WEBSITE, stale));
  if (CHECK) outdated.push(`${shown} has no recordable snippet`);
  else
    console.warn(`warning  ${shown} has no recordable snippet; delete it if the snippet is gone`);
}

if (failures.length > 0) {
  console.error(
    `\nRecording failed:\n${failures.map((f) => `  ${f.replace(/\n/g, '\n    ')}`).join('\n')}`,
  );
}
if (outdated.length > 0) {
  console.error(
    `\nRecordings differ (run pnpm --filter website docs:record):\n${outdated.map((o) => `  ${o}`).join('\n')}`,
  );
}
process.exit(failures.length > 0 || outdated.length > 0 ? 1 : 0);
