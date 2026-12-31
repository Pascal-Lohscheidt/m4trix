import type { TraceAgentRef, TraceMetadata, TraceRun, TraceRunType } from './types.js';

export type AgentCandidateRun = {
  runId: string;
  parentRunId?: string;
  type: TraceRunType;
  name: string;
  metadata?: TraceMetadata;
  extra?: Record<string, unknown>;
  isLangGraphGraph?: boolean;
  agent?: TraceAgentRef;
};

export type AgentRunNameContext = {
  type: TraceRunType;
  name: string;
  metadata?: TraceMetadata;
  tags?: string[];
  model?: string;
  provider?: string;
  parent?: {
    type: TraceRunType;
    name: string;
    metadata?: TraceMetadata;
  };
  agent?: TraceAgentRef;
};

export type NameByAgentOptions = {
  fallback?: (run: AgentRunNameContext) => string | undefined;
  types?: readonly TraceRunType[];
  separator?: string;
};

const LANGGRAPH_GRAPH_CLASSES = new Set(['CompiledStateGraph', 'CompiledGraph', 'Pregel']);

const LEAF_SPAN_TYPES = new Set<string>([
  'llm',
  'chat_model',
  'tool',
  'retriever',
  'embedding',
  'prompt',
  'parser',
]);

const DEFAULT_NAME_BY_AGENT_TYPES: readonly TraceRunType[] = ['llm', 'chat_model'];
const DEFAULT_NAME_BY_AGENT_SEPARATOR = ' · ';

export const GENERIC_GRAPH_NAMES = new Set([
  'LangGraph',
  'Pregel',
  'CompiledStateGraph',
  'chain',
  'RunnableSequence',
  'RunnableLambda',
]);

export const LANGGRAPH_PLUMBING_REGEX =
  /^(?:__start__|__end__|ChannelWrite<.*>|Branch<.*>|RunnableSequence|RunnableLambda)$/;

/**
 * Returns `true` when `extra.serialized.id` identifies a compiled LangGraph graph
 * (`CompiledStateGraph`, `CompiledGraph`, or `Pregel` under a `langgraph` namespace).
 */
export function isLangGraphGraphSerialized(extra?: Record<string, unknown>): boolean {
  if (!extra || typeof extra !== 'object') return false;
  const serialized = extra.serialized;
  if (!serialized || typeof serialized !== 'object' || Array.isArray(serialized)) return false;
  const id = (serialized as Record<string, unknown>).id;
  if (!Array.isArray(id) || id.length === 0) return false;

  const parts: string[] = [];
  for (const item of id) {
    if (typeof item !== 'string') return false;
    parts.push(item);
  }

  const last = parts[parts.length - 1];
  if (!last || !LANGGRAPH_GRAPH_CLASSES.has(last)) return false;
  return parts.some((part) => part.toLowerCase().includes('langgraph'));
}

/**
 * Resolves the owning agent for `run` given its ancestor chain ordered nearest-to-farthest
 * (`[parent, grandparent, ..., root]`).
 *
 * Tier 1 (explicit): the run itself when it was renamed, i.e. its own `metadata.agent` differs from
 * the one it would have inherited; else the nearest ancestor with `type === 'agent'` or
 * `metadata.agent` (resolved to its originating ancestor), or `run.metadata.agent` on leaf spans.
 * Tier 2 (fallback): nearest LangGraph graph ancestor with a meaningful name (or the mounting
 * chain node when an unnamed `'LangGraph'` subgraph is mounted as a node).
 */
export function resolveAgentFromAncestors(
  run: AgentCandidateRun,
  ancestors: readonly AgentCandidateRun[],
  options?: { graphRunIds?: ReadonlySet<string> },
): TraceAgentRef | undefined {
  // Tier 1: explicit rules.
  const own = run.type === 'agent' ? undefined : readNonEmptyString(run.metadata?.agent);
  const inherited = explicitAgentOf(ancestors);
  if (own && own !== inherited?.name && isRenamed(own, ancestors)) {
    return { name: own, runId: run.runId };
  }
  if (inherited) return inherited;
  if (own && LEAF_SPAN_TYPES.has(run.type)) return { name: own, runId: run.runId };

  // Tier 2: LangGraph graph fallback (Rule 3), nearest-first.
  for (let i = 0; i < ancestors.length; i += 1) {
    const anc = ancestors[i];
    if (!anc) continue;

    const isGraph =
      anc.isLangGraphGraph === true ||
      isLangGraphGraphSerialized(anc.extra) ||
      Boolean(options?.graphRunIds?.has(anc.runId));
    if (!isGraph) continue;

    const trimmedName = anc.name.trim();
    if (isUsableGraphName(trimmedName)) {
      return { name: trimmedName, runId: anc.runId };
    }

    if (trimmedName === 'LangGraph') {
      const mount = ancestors[i + 1];
      if (mount && mount.type === 'chain') {
        const mountName = mount.name.trim();
        if (isUsableGraphName(mountName)) {
          return { name: mountName, runId: mount.runId };
        }
      }
    }
  }

  return undefined;
}

/**
 * Infers the owning agent of `targetRun` from the full list of runs in a trace, including a
 * structural LangGraph fallback for historical traces whose `extra` payloads were redacted.
 */
export function inferAgentFromRuns(
  runs: readonly TraceRun[],
  targetRun: TraceRun,
): TraceAgentRef | undefined {
  const byId = new Map<string, TraceRun>();
  for (const candidate of runs) {
    byId.set(candidate.runId, candidate);
  }

  const ancestors = collectAncestors(byId, targetRun);
  const graphRunIds = detectGraphRunIds(runs, byId);

  return resolveAgentFromAncestors(targetRun, ancestors, { graphRunIds });
}

/**
 * Builds the root-to-parent display name path (`[root.name, ..., parent.name]`) for `targetRun`,
 * excluding `targetRun` itself. Returns `undefined` when `targetRun` has no parent in `runs`.
 */
export function buildRunPath(runs: readonly TraceRun[], targetRun: TraceRun): string[] | undefined {
  const byId = new Map<string, TraceRun>();
  for (const candidate of runs) {
    byId.set(candidate.runId, candidate);
  }

  const ancestors = collectAncestors(byId, targetRun);
  if (ancestors.length === 0) return undefined;

  return ancestors.reverse().map((anc) => anc.name);
}

/**
 * Creates a `nameRun` callback that prefixes matching runs (default: `llm` and `chat_model`) with
 * their resolved agent name (e.g. `researcher · ChatBedrockConverse`), composing cleanly with an
 * optional `fallback` namer and avoiding duplicate prefixes.
 */
export function nameByAgent(
  options?: NameByAgentOptions,
): (run: AgentRunNameContext) => string | undefined {
  const types = options?.types ?? DEFAULT_NAME_BY_AGENT_TYPES;
  const separator = options?.separator ?? DEFAULT_NAME_BY_AGENT_SEPARATOR;
  const fallback = options?.fallback;

  return (run: AgentRunNameContext): string | undefined => {
    const custom = fallback?.(run)?.trim() || undefined;
    const agentName = run.agent?.name.trim();
    if (!types.includes(run.type) || !agentName) {
      return custom;
    }

    const base = custom ?? run.name;
    if (!base) return agentName;
    if (base === agentName || base.startsWith(`${agentName}${separator}`)) {
      return base;
    }
    return `${agentName}${separator}${base}`;
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** The nearest ancestor with `type === 'agent'` (Rule 1) or `metadata.agent` (Rule 2). */
function explicitAgentOf(ancestors: readonly AgentCandidateRun[]): TraceAgentRef | undefined {
  for (const [i, anc] of ancestors.entries()) {
    if (anc.type === 'agent') {
      const name = anc.name.trim();
      if (name) return { name, runId: anc.runId };
    }

    const agent = readNonEmptyString(anc.metadata?.agent);
    if (!agent) continue;
    let origin = anc;
    for (const next of ancestors.slice(i + 1)) {
      if (readNonEmptyString(next.metadata?.agent) !== agent) break;
      origin = next;
    }
    return { name: agent, runId: origin.runId };
  }
  return undefined;
}

/**
 * LangChain copies `metadata` down to every child run, so a name other than the one that the nearest
 * ancestor with a `metadata.agent` has was given on purpose, at that call. Without such an ancestor
 * there is nothing that it replaces.
 */
function isRenamed(own: string, ancestors: readonly AgentCandidateRun[]): boolean {
  for (const anc of ancestors) {
    const agent = readNonEmptyString(anc.metadata?.agent);
    if (agent) return agent !== own;
  }
  return false;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isUsableGraphName(name: string): boolean {
  return name.length > 0 && !GENERIC_GRAPH_NAMES.has(name) && !LANGGRAPH_PLUMBING_REGEX.test(name);
}

function collectAncestors(byId: ReadonlyMap<string, TraceRun>, targetRun: TraceRun): TraceRun[] {
  const ancestors: TraceRun[] = [];
  const visited = new Set<string>([targetRun.runId]);
  let currentParentId = targetRun.parentRunId;

  while (currentParentId && !visited.has(currentParentId)) {
    const parent = byId.get(currentParentId);
    if (!parent) break;
    visited.add(parent.runId);
    ancestors.push(parent);
    currentParentId = parent.parentRunId;
  }

  return ancestors;
}

function detectGraphRunIds(
  runs: readonly TraceRun[],
  byId: ReadonlyMap<string, TraceRun>,
): Set<string> {
  const graphRunIds = new Set<string>();

  for (const run of runs) {
    if (isLangGraphGraphSerialized(run.extra)) {
      graphRunIds.add(run.runId);
    }

    if (!run.parentRunId) continue;
    const parent = byId.get(run.parentRunId);
    if (!parent || parent.type !== 'chain') continue;
    if (isChildInDeeperLangGraphScope(parent, run)) {
      graphRunIds.add(parent.runId);
    }
  }

  return graphRunIds;
}

function hasLangGraphNodeMetadata(metadata?: TraceMetadata): boolean {
  if (!metadata) return false;
  return (
    typeof metadata.langgraph_step === 'number' ||
    readNonEmptyString(metadata.langgraph_node) !== undefined
  );
}

function checkpointNsDepth(metadata?: TraceMetadata): number {
  const ns = readNonEmptyString(metadata?.langgraph_checkpoint_ns);
  if (!ns) return 0;
  return ns.split('|').filter((segment) => segment.length > 0).length;
}

function isChildInDeeperLangGraphScope(parent: TraceRun, child: TraceRun): boolean {
  if (!hasLangGraphNodeMetadata(child.metadata)) return false;

  const childDepth = checkpointNsDepth(child.metadata);
  const parentDepth = checkpointNsDepth(parent.metadata);
  if (childDepth > 0 || parentDepth > 0) {
    return childDepth > parentDepth;
  }

  if (!hasLangGraphNodeMetadata(parent.metadata)) return true;

  const parentNode = readNonEmptyString(parent.metadata?.langgraph_node);
  const childNode = readNonEmptyString(child.metadata?.langgraph_node);
  return Boolean(parentNode && childNode && parentNode !== childNode);
}
