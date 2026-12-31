import { describe, expect, it } from 'vitest';
import {
  type AgentCandidateRun,
  buildRunPath,
  GENERIC_GRAPH_NAMES,
  inferAgentFromRuns,
  isLangGraphGraphSerialized,
  LANGGRAPH_PLUMBING_REGEX,
  nameByAgent,
  resolveAgentFromAncestors,
} from './agent-context.js';
import type { TraceRun } from './types.js';

function makeRun(overrides: Partial<TraceRun> = {}): TraceRun {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    runId: 'run-1',
    type: 'chain',
    name: 'run',
    status: 'success',
    startTime: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<AgentCandidateRun> = {}): AgentCandidateRun {
  return {
    runId: 'run-1',
    type: 'chain',
    name: 'run',
    ...overrides,
  };
}

describe('isLangGraphGraphSerialized', () => {
  it('matches CompiledStateGraph, CompiledGraph, and Pregel under langgraph namespaces', () => {
    expect(
      isLangGraphGraphSerialized({
        serialized: { id: ['langgraph', 'graph', 'state', 'CompiledStateGraph'] },
      }),
    ).toBe(true);
    expect(
      isLangGraphGraphSerialized({
        serialized: { id: ['LangGraph', 'graph', 'CompiledGraph'] },
      }),
    ).toBe(true);
    expect(
      isLangGraphGraphSerialized({
        serialized: { id: ['@langchain/langgraph', 'pregel', 'Pregel'] },
      }),
    ).toBe(true);
  });

  it('rejects missing, non-langgraph, non-graph, or malformed serialized ids', () => {
    expect(isLangGraphGraphSerialized(undefined)).toBe(false);
    expect(isLangGraphGraphSerialized({})).toBe(false);
    expect(isLangGraphGraphSerialized({ serialized: null })).toBe(false);
    expect(isLangGraphGraphSerialized({ serialized: { id: [] } })).toBe(false);
    expect(
      isLangGraphGraphSerialized({
        serialized: { id: ['langchain_core', 'runnables', 'RunnableSequence'] },
      }),
    ).toBe(false);
    expect(
      isLangGraphGraphSerialized({
        serialized: { id: ['custom', 'CompiledStateGraph'] },
      }),
    ).toBe(false);
    expect(
      isLangGraphGraphSerialized({
        serialized: { id: ['langgraph', 'graph', 'ChannelWrite'] },
      }),
    ).toBe(false);
    expect(
      isLangGraphGraphSerialized({
        serialized: { id: ['langgraph', 123, 'CompiledStateGraph'] },
      }),
    ).toBe(false);
  });
});

describe('constants', () => {
  it('exports GENERIC_GRAPH_NAMES and LANGGRAPH_PLUMBING_REGEX', () => {
    for (const name of [
      'LangGraph',
      'Pregel',
      'CompiledStateGraph',
      'chain',
      'RunnableSequence',
      'RunnableLambda',
    ]) {
      expect(GENERIC_GRAPH_NAMES.has(name)).toBe(true);
    }
    expect(LANGGRAPH_PLUMBING_REGEX.test('__start__')).toBe(true);
    expect(LANGGRAPH_PLUMBING_REGEX.test('__end__')).toBe(true);
    expect(LANGGRAPH_PLUMBING_REGEX.test('ChannelWrite<messages>')).toBe(true);
    expect(LANGGRAPH_PLUMBING_REGEX.test('Branch<route>')).toBe(true);
    expect(LANGGRAPH_PLUMBING_REGEX.test('RunnableSequence')).toBe(true);
    expect(LANGGRAPH_PLUMBING_REGEX.test('RunnableLambda')).toBe(true);
    expect(LANGGRAPH_PLUMBING_REGEX.test('researcher')).toBe(false);
  });
});

describe('resolveAgentFromAncestors', () => {
  it('resolves nearest ancestor with type === "agent" (Rule 1)', () => {
    const outer = makeCandidate({ runId: 'a-outer', type: 'agent', name: 'supervisor' });
    const inner = makeCandidate({ runId: 'a-inner', type: 'agent', name: ' researcher ' });
    const node = makeCandidate({ runId: 'n-1', type: 'chain', name: 'call_model' });
    const llm = makeCandidate({ runId: 'llm-1', type: 'chat_model', name: 'ChatOpenAI' });

    expect(resolveAgentFromAncestors(llm, [node, inner, outer])).toEqual({
      name: 'researcher',
      runId: 'a-inner',
    });

    // Nested agent itself resolves to its enclosing outer agent.
    expect(resolveAgentFromAncestors(inner, [outer])).toEqual({
      name: 'supervisor',
      runId: 'a-outer',
    });
  });

  it('resolves metadata.agent to the originating ancestor when inherited down the chain (Rule 2)', () => {
    const root = makeCandidate({
      runId: 'c-root',
      type: 'chain',
      name: 'POST /chat',
    });
    const origin = makeCandidate({
      runId: 'c-origin',
      type: 'chain',
      name: 'runPlanner',
      metadata: { agent: 'planner' },
    });
    const mid = makeCandidate({
      runId: 'c-mid',
      type: 'chain',
      name: 'RunnableSequence',
      metadata: { agent: 'planner' },
    });
    const llm = makeCandidate({
      runId: 'llm-1',
      type: 'chat_model',
      name: 'ChatOpenAI',
      metadata: { agent: 'planner' },
    });

    expect(resolveAgentFromAncestors(llm, [mid, origin, root])).toEqual({
      name: 'planner',
      runId: 'c-origin',
    });
  });

  it('stops walking metadata.agent origin when an ancestor has a different agent name', () => {
    const outer = makeCandidate({
      runId: 'c-outer',
      type: 'chain',
      name: 'outer',
      metadata: { agent: 'supervisor' },
    });
    const subOrigin = makeCandidate({
      runId: 'c-sub',
      type: 'chain',
      name: 'sub',
      metadata: { agent: 'writer' },
    });
    const subStep = makeCandidate({
      runId: 'c-step',
      type: 'chain',
      name: 'step',
      metadata: { agent: 'writer' },
    });
    const llm = makeCandidate({
      runId: 'llm-1',
      type: 'chat_model',
      name: 'ChatAnthropic',
    });

    expect(resolveAgentFromAncestors(llm, [subStep, subOrigin, outer])).toEqual({
      name: 'writer',
      runId: 'c-sub',
    });
  });

  it('handles run.metadata.agent on leaf spans vs container chains', () => {
    const plainRoot = makeCandidate({ runId: 'r-root', type: 'chain', name: 'POST /support/chat' });

    for (const leafType of ['llm', 'chat_model', 'tool', 'retriever', 'embedding'] as const) {
      const leaf = makeCandidate({
        runId: `leaf-${leafType}`,
        type: leafType,
        name: 'leaf',
        metadata: { agent: 'classifier' },
      });
      expect(resolveAgentFromAncestors(leaf, [plainRoot])).toEqual({
        name: 'classifier',
        runId: `leaf-${leafType}`,
      });
    }

    // A chain introducing metadata.agent with no parent having it is the container itself.
    const containerChain = makeCandidate({
      runId: 'c-agent',
      type: 'chain',
      name: 'runClassifier',
      metadata: { agent: 'classifier' },
    });
    expect(resolveAgentFromAncestors(containerChain, [plainRoot])).toBeUndefined();

    // Children of that container resolve to the container's runId.
    const childLlm = makeCandidate({ runId: 'llm-child', type: 'chat_model', name: 'ChatOpenAI' });
    expect(resolveAgentFromAncestors(childLlm, [containerChain, plainRoot])).toEqual({
      name: 'classifier',
      runId: 'c-agent',
    });

    // An agent-typed span itself does not resolve to itself via run.metadata.agent.
    const agentRun = makeCandidate({
      runId: 'a-1',
      type: 'agent',
      name: 'researcher',
      metadata: { agent: 'researcher' },
    });
    expect(resolveAgentFromAncestors(agentRun, [plainRoot])).toBeUndefined();
  });

  describe('with a metadata.agent of its own', () => {
    const lead = makeCandidate({
      runId: 'c-lead',
      type: 'chain',
      name: 'lead',
      metadata: { agent: 'lead' },
    });
    const tool = makeCandidate({
      runId: 't-1',
      type: 'tool',
      name: 'transcribe_page',
      metadata: { agent: 'lead' },
    });
    const model = (agent: string) =>
      makeCandidate({
        runId: 'llm-1',
        type: 'chat_model',
        name: 'ChatBedrockConverse',
        metadata: { agent },
      });

    it('is its own agent when it was renamed', () => {
      expect(resolveAgentFromAncestors(model('page-transcriber'), [tool, lead])).toEqual({
        name: 'page-transcriber',
        runId: 'llm-1',
      });
    });

    it('is of the ancestor that the name comes from when it only inherits it', () => {
      const origin = { name: 'lead', runId: 'c-lead' };
      expect(resolveAgentFromAncestors(model('lead'), [tool, lead])).toEqual(origin);
      // Also when a run in between has no metadata.
      const bare = makeCandidate({ runId: 'c-bare', type: 'chain', name: 'step' });
      expect(resolveAgentFromAncestors(model('lead'), [bare, lead])).toEqual(origin);
    });

    it.each(['chain', 'tool'] as const)('a renamed %s owns what is under it', (type) => {
      const renamed = makeCandidate({
        runId: 'x-sub',
        type,
        name: 'transcribe',
        metadata: { agent: 'page-transcriber' },
      });
      const sub = { name: 'page-transcriber', runId: 'x-sub' };
      expect(resolveAgentFromAncestors(renamed, [tool, lead])).toEqual(sub);
      expect(resolveAgentFromAncestors(model('page-transcriber'), [renamed, tool, lead])).toEqual(
        sub,
      );
    });

    it('stays with an agent run above it, unless it was renamed under that', () => {
      const agentRun = makeCandidate({ runId: 'a-1', type: 'agent', name: 'Lead Agent' });
      const ofRun = { name: 'Lead Agent', runId: 'a-1' };
      expect(resolveAgentFromAncestors(model('lead'), [agentRun])).toEqual(ofRun);
      expect(resolveAgentFromAncestors(model('lead'), [agentRun, lead])).toEqual(ofRun);
      expect(resolveAgentFromAncestors(model('page-transcriber'), [agentRun, lead])).toEqual({
        name: 'page-transcriber',
        runId: 'llm-1',
      });
      // The agent run has that name already.
      expect(resolveAgentFromAncestors(model('Lead Agent'), [agentRun, lead])).toEqual(ofRun);
    });
  });

  it('prefers Tier 1 explicit rules over nearer Tier 2 LangGraph graphs', () => {
    const explicitOuter = makeCandidate({
      runId: 'a-outer',
      type: 'agent',
      name: 'explicit-agent',
    });
    const innerGraph = makeCandidate({
      runId: 'g-inner',
      type: 'chain',
      name: 'graph_sub',
      isLangGraphGraph: true,
    });
    const llm = makeCandidate({ runId: 'llm-1', type: 'chat_model', name: 'ChatOpenAI' });

    expect(resolveAgentFromAncestors(llm, [innerGraph, explicitOuter])).toEqual({
      name: 'explicit-agent',
      runId: 'a-outer',
    });

    // Leaf run.metadata.agent (Tier 1) also takes precedence over a Tier 2 LangGraph graph.
    const taggedLlm = makeCandidate({
      runId: 'llm-2',
      type: 'chat_model',
      name: 'ChatOpenAI',
      metadata: { agent: 'override-leaf' },
    });
    expect(resolveAgentFromAncestors(taggedLlm, [innerGraph])).toEqual({
      name: 'override-leaf',
      runId: 'llm-2',
    });
  });

  it('falls back to nearest named LangGraph graph (Rule 3)', () => {
    const outerGraph = makeCandidate({
      runId: 'g-outer',
      type: 'chain',
      name: 'supervisor_graph',
      extra: { serialized: { id: ['langgraph', 'graph', 'state', 'CompiledStateGraph'] } },
    });
    const innerGraph = makeCandidate({
      runId: 'g-inner',
      type: 'chain',
      name: 'research_graph',
      isLangGraphGraph: true,
    });
    const node = makeCandidate({ runId: 'n-1', type: 'chain', name: 'agent' });
    const llm = makeCandidate({ runId: 'llm-1', type: 'chat_model', name: 'ChatBedrockConverse' });

    expect(resolveAgentFromAncestors(llm, [node, innerGraph, outerGraph])).toEqual({
      name: 'research_graph',
      runId: 'g-inner',
    });
  });

  it('resolves unnamed "LangGraph" subgraph to its mounting chain node name', () => {
    const outerGraph = makeCandidate({
      runId: 'g-outer',
      type: 'chain',
      name: 'supervisor',
      isLangGraphGraph: true,
    });
    const mountNode = makeCandidate({
      runId: 'n-mount',
      type: 'chain',
      name: 'writing_graph',
    });
    const unnamedSubgraph = makeCandidate({
      runId: 'g-sub',
      type: 'chain',
      name: 'LangGraph',
      isLangGraphGraph: true,
    });
    const innerNode = makeCandidate({ runId: 'n-draft', type: 'chain', name: 'draft' });
    const llm = makeCandidate({ runId: 'llm-1', type: 'chat_model', name: 'ChatOpenAI' });

    expect(
      resolveAgentFromAncestors(llm, [innerNode, unnamedSubgraph, mountNode, outerGraph]),
    ).toEqual({
      name: 'writing_graph',
      runId: 'n-mount',
    });
  });

  it('skips generic and plumbing names on LangGraph graphs and returns undefined when none apply', () => {
    const unnamedRoot = makeCandidate({
      runId: 'g-root',
      type: 'chain',
      name: 'LangGraph',
      isLangGraphGraph: true,
    });
    const node = makeCandidate({ runId: 'n-agent', type: 'chain', name: 'agent' });
    const llm = makeCandidate({ runId: 'llm-1', type: 'chat_model', name: 'ChatOpenAI' });

    // Standalone unnamed createReactAgent({}) named 'LangGraph' -> undefined.
    expect(resolveAgentFromAncestors(llm, [node, unnamedRoot])).toBeUndefined();

    // Plain HTTP chain -> undefined.
    const httpChain = makeCandidate({ runId: 'c-http', type: 'chain', name: 'POST /support/chat' });
    expect(resolveAgentFromAncestors(llm, [httpChain])).toBeUndefined();

    // Plumbing mount name is ignored.
    const plumbingMount = makeCandidate({
      runId: 'n-plumb',
      type: 'chain',
      name: 'ChannelWrite<messages>',
    });
    expect(resolveAgentFromAncestors(llm, [node, unnamedRoot, plumbingMount])).toBeUndefined();
  });
});

describe('inferAgentFromRuns', () => {
  it('infers agent from historical traces where extra was redacted using LangGraph metadata structure', () => {
    const supervisor = makeRun({
      runId: 'g-sup',
      type: 'chain',
      name: 'supervisor',
    });
    const planNode = makeRun({
      runId: 'n-plan',
      parentRunId: 'g-sup',
      type: 'chain',
      name: 'plan',
      metadata: {
        langgraph_step: 1,
        langgraph_node: 'plan',
        langgraph_checkpoint_ns: 'plan:111',
      },
    });
    const planLlm = makeRun({
      runId: 'llm-plan',
      parentRunId: 'n-plan',
      type: 'chat_model',
      name: 'ChatBedrockConverse',
      metadata: {
        langgraph_step: 1,
        langgraph_node: 'plan',
        langgraph_checkpoint_ns: 'plan:111',
      },
    });
    const mountWriter = makeRun({
      runId: 'n-writer',
      parentRunId: 'g-sup',
      type: 'chain',
      name: 'writing_graph',
      metadata: {
        langgraph_step: 2,
        langgraph_node: 'writing_graph',
        langgraph_checkpoint_ns: 'writing_graph:222',
      },
    });
    const unnamedSubgraph = makeRun({
      runId: 'g-sub',
      parentRunId: 'n-writer',
      type: 'chain',
      name: 'LangGraph',
      metadata: {
        langgraph_step: 2,
        langgraph_node: 'writing_graph',
        langgraph_checkpoint_ns: 'writing_graph:222',
      },
    });
    const draftNode = makeRun({
      runId: 'n-draft',
      parentRunId: 'g-sub',
      type: 'chain',
      name: 'draft',
      metadata: {
        langgraph_step: 1,
        langgraph_node: 'draft',
        langgraph_checkpoint_ns: 'writing_graph:222|draft:333',
      },
    });
    const draftLlm = makeRun({
      runId: 'llm-draft',
      parentRunId: 'n-draft',
      type: 'chat_model',
      name: 'ChatBedrockConverse',
      metadata: {
        langgraph_step: 1,
        langgraph_node: 'draft',
        langgraph_checkpoint_ns: 'writing_graph:222|draft:333',
      },
    });

    const runs = [supervisor, planNode, planLlm, mountWriter, unnamedSubgraph, draftNode, draftLlm];

    expect(inferAgentFromRuns(runs, planLlm)).toEqual({
      name: 'supervisor',
      runId: 'g-sup',
    });
    expect(inferAgentFromRuns(runs, draftLlm)).toEqual({
      name: 'writing_graph',
      runId: 'n-writer',
    });
  });

  it('handles parentRunId cycles without infinite looping', () => {
    const a = makeRun({ runId: 'a', parentRunId: 'b', type: 'chain', name: 'loop-a' });
    const b = makeRun({ runId: 'b', parentRunId: 'a', type: 'chain', name: 'loop-b' });
    const llm = makeRun({ runId: 'llm', parentRunId: 'a', type: 'chat_model', name: 'ChatOpenAI' });

    expect(inferAgentFromRuns([a, b, llm], llm)).toBeUndefined();
  });
});

describe('buildRunPath', () => {
  it('returns root-to-parent display names excluding the target run', () => {
    const root = makeRun({ runId: 'r-root', name: 'POST /chat' });
    const agent = makeRun({ runId: 'r-agent', parentRunId: 'r-root', type: 'agent', name: 'qa' });
    const node = makeRun({ runId: 'r-node', parentRunId: 'r-agent', name: 'retrieve_and_answer' });
    const llm = makeRun({
      runId: 'r-llm',
      parentRunId: 'r-node',
      type: 'chat_model',
      name: 'ChatOpenAI',
    });

    const runs = [root, agent, node, llm];

    expect(buildRunPath(runs, llm)).toEqual(['POST /chat', 'qa', 'retrieve_and_answer']);
    expect(buildRunPath(runs, agent)).toEqual(['POST /chat']);
    expect(buildRunPath(runs, root)).toBeUndefined();
  });

  it('returns undefined when parentRunId is missing from runs and is cycle-safe', () => {
    const orphan = makeRun({ runId: 'orphan', parentRunId: 'missing', name: 'ChatOpenAI' });
    expect(buildRunPath([orphan], orphan)).toBeUndefined();

    const a = makeRun({ runId: 'a', parentRunId: 'b', name: 'A' });
    const b = makeRun({ runId: 'b', parentRunId: 'a', name: 'B' });
    const llm = makeRun({ runId: 'llm', parentRunId: 'a', type: 'chat_model', name: 'LLM' });
    expect(buildRunPath([a, b, llm], llm)).toEqual(['B', 'A']);
  });
});

describe('nameByAgent', () => {
  it('prefixes llm and chat_model runs by default and skips other run types', () => {
    const namer = nameByAgent();
    const agent = { name: 'researcher', runId: 'a-1' };

    expect(namer({ type: 'chat_model', name: 'ChatBedrockConverse', agent })).toBe(
      'researcher · ChatBedrockConverse',
    );
    expect(namer({ type: 'llm', name: 'claude-sonnet', agent })).toBe('researcher · claude-sonnet');
    expect(namer({ type: 'tool', name: 'web_search', agent })).toBeUndefined();
    expect(namer({ type: 'chat_model', name: 'ChatBedrockConverse' })).toBeUndefined();
  });

  it('composes with fallback, supports custom types/separator, and never double-prefixes', () => {
    const namer = nameByAgent({
      types: ['chat_model', 'tool'],
      separator: ' / ',
      fallback: (run) => (typeof run.metadata?.role === 'string' ? run.metadata.role : undefined),
    });
    const agent = { name: 'planner', runId: 'a-2' };

    // Composes with fallback on matching types.
    expect(
      namer({
        type: 'chat_model',
        name: 'ChatOpenAI',
        metadata: { role: 'plan-step' },
        agent,
      }),
    ).toBe('planner / plan-step');

    // Returns fallback verbatim when no agent is present.
    expect(
      namer({
        type: 'chat_model',
        name: 'ChatOpenAI',
        metadata: { role: 'plan-step' },
      }),
    ).toBe('plan-step');

    // Returns fallback verbatim for excluded types.
    expect(
      namer({
        type: 'chain',
        name: 'step',
        metadata: { role: 'custom-chain' },
        agent,
      }),
    ).toBe('custom-chain');

    // Idempotent when fallback already equals agent name or starts with prefix.
    expect(
      namer({
        type: 'chat_model',
        name: 'ChatOpenAI',
        metadata: { role: 'planner' },
        agent,
      }),
    ).toBe('planner');
    expect(
      namer({
        type: 'chat_model',
        name: 'ChatOpenAI',
        metadata: { role: 'planner / plan-step' },
        agent,
      }),
    ).toBe('planner / plan-step');

    // Idempotent when run.name already starts with prefix.
    expect(
      namer({
        type: 'tool',
        name: 'planner / search',
        agent,
      }),
    ).toBe('planner / search');
  });
});
