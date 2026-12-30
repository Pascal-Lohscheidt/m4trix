/**
 * Writes the code of a book shop with 3 to 100 agents, once for m4trix and once for LangGraph. The
 * pages show it, and the counts of changed lines on them come from the same code.
 */

const AREAS = [
  'orders',
  'refunds',
  'delivery',
  'billing',
  'stock',
  'returns',
  'reviews',
  'gifts',
  'accounts',
  'plans',
];

/** What wakes an agent up, and what it hands on. */
const ROLES: Record<string, { on: string; out?: string }> = {
  answer: { on: 'asked', out: 'answered' },
  check: { on: 'asked', out: 'checked' },
  suggest: { on: 'answered', out: 'suggested' },
  escalate: { on: 'checked' },
  remember: { on: 'answered' },
  tag: { on: 'asked', out: 'tagged' },
  translate: { on: 'answered', out: 'translated' },
  notify: { on: 'answered' },
  report: { on: 'tagged' },
  audit: { on: 'checked' },
};

export interface ShopAgent {
  id: string;
  area: string;
  role: string;
  on: string;
  out?: string;
  /** The agent that wakes it up. */
  from: string;
}

export type Library = 'm4' | 'lg';

/** File name to code. */
export type Files = Record<string, string>;

const roleNames = Object.keys(ROLES);
const upper = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** The 99 agents besides `triage`, in the order they are added: new topics take turns with more agents. */
export const AGENTS: ShopAgent[] = AREAS.flatMap((area, a) =>
  roleNames.map((role, r) => ({ area, role, order: a * 3 + r + (r ? a * 0.01 : -0.5) })),
)
  .sort((a, b) => a.order - b.order)
  .slice(0, 99)
  .map(({ area, role }) => {
    const { on, out } = ROLES[role] ?? { on: 'asked' };
    const source = roleNames.find((name) => ROLES[name]?.out === on) ?? '';
    return {
      id: `${area}${upper(role)}`,
      area,
      role,
      on,
      out,
      from: on === 'asked' ? 'triage' : `${area}${upper(source)}`,
    };
  });

export const fileOf = (agent: ShopAgent) => `agents/${agent.id}.ts`;

const eventName = (agent: ShopAgent, what: string) => `${upper(agent.area)}${upper(what)}`;
const topicsOf = (agents: ShopAgent[]) =>
  agents.filter((agent) => agent.role === 'answer').map((agent) => agent.area);

/** The file of one agent. */
export const agentCode: Record<Library, (agent: ShopAgent) => string> = {
  m4(agent) {
    const { id, area, on, out } = agent;
    const listens = on === 'asked' ? `asked.${area}` : eventName(agent, on);
    const emits = out && eventName(agent, out);
    return [
      `import { Agent${emits ? ', AgentNetworkEvent, S' : ''} } from '@m4trix/core';`,
      on === 'asked'
        ? `import { asked } from '../events.ts';`
        : `import { ${listens} } from './${agent.from}.ts';`,
      `import { work } from '../work.ts';`,
      '',
      ...(emits
        ? [
            `export const ${emits} = AgentNetworkEvent.of('${area}-${out}', S.Struct({ text: S.String }));`,
            '',
          ]
        : []),
      `export const ${id} = Agent.of('${id}')`,
      `  .listensTo([${listens}])`,
      ...(emits
        ? [
            `  .emits([${emits}])`,
            `  .logic(async ({ triggerEvent, emit }) => {`,
            `    emit(${emits}.make({ text: await work('${id}', triggerEvent.payload.text) }));`,
          ]
        : [
            `  .logic(async ({ triggerEvent }) => {`,
            `    await work('${id}', triggerEvent.payload.text);`,
          ]),
      '  });',
    ].join('\n');
  },
  lg({ id, area, on, out }) {
    const input = on === 'asked' ? 'text' : `${area}${upper(on)}`;
    return [
      `import type { S } from '../state.ts';`,
      `import { work } from '../work.ts';`,
      '',
      ...(out
        ? [
            `export const ${id} = async (state: S) => ({`,
            `  ${area}${upper(out)}: await work('${id}', state.${input}),`,
            '});',
          ]
        : [
            `export const ${id} = async (state: S) => {`,
            `  await work('${id}', state.${input});`,
            '};',
          ]),
    ].join('\n');
  },
};

/** The files that all agents share, for a shop with these agents. */
export const sharedCode: Record<Library, (agents: ShopAgent[]) => Files> = {
  m4: (agents) => ({
    'network.ts': [
      `import { AgentNetwork } from '@m4trix/core';`,
      ...agents.map((agent) => `import { ${agent.id} } from './${fileOf(agent)}';`),
      `import { triage } from './triage.ts';`,
      '',
      'export const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {',
      `  const work = createChannel('work').proxy(proxy.sse());`,
      '  registerAgent(triage).subscribe(mainChannel).publishTo(work);',
      ...agents.map(
        ({ id, out }) => `  registerAgent(${id}).subscribe(work)${out ? '.publishTo(work)' : ''};`,
      ),
      '});',
    ].join('\n'),
    'events.ts': [
      `import { AgentNetworkEvent, S } from '@m4trix/core';`,
      '',
      'const text = S.Struct({ text: S.String });',
      `export const Question = AgentNetworkEvent.of('question', text);`,
      'export const asked = {',
      ...topicsOf(agents).map(
        (topic) => `  ${topic}: AgentNetworkEvent.of('${topic}-asked', text),`,
      ),
      '};',
    ].join('\n'),
  }),
  lg: (agents) => ({
    'graph.ts': [
      `import { START, StateGraph } from '@langchain/langgraph';`,
      ...agents.map((agent) => `import { ${agent.id} } from './${fileOf(agent)}';`),
      `import { State } from './state.ts';`,
      `import { triage } from './triage.ts';`,
      `import { next } from './routes.ts';`,
      '',
      'export const graph = new StateGraph(State)',
      '  .addNode({',
      '    triage,',
      ...agents.map((agent) => `    ${agent.id},`),
      '  })',
      `  .addEdge(START, 'triage')`,
      `  .addConditionalEdges('triage', (s) => [...next[s.topic]])`,
      ...agents
        .filter((agent) => agent.on !== 'asked')
        .map((agent) => `  .addEdge('${agent.from}', '${agent.id}')`),
      '  .compile();',
    ].join('\n'),
    'routes.ts': [
      'export const next = {',
      ...topicsOf(agents).map((topic) => {
        const first = agents.filter((agent) => agent.area === topic && agent.on === 'asked');
        return `  ${topic}: [${first.map((agent) => `'${agent.id}'`).join(', ')}],`;
      }),
      '} as const;',
      'export type Topic = keyof typeof next;',
    ].join('\n'),
    'state.ts': [
      `import { Annotation } from '@langchain/langgraph';`,
      `import type { Topic } from './routes.ts';`,
      '',
      'export const State = Annotation.Root({',
      '  text: Annotation<string>,',
      '  topic: Annotation<Topic>,',
      ...agents.flatMap(({ area, out }) =>
        out ? [`  ${area}${upper(out)}: Annotation<string>,`] : [],
      ),
      '});',
      'export type S = typeof State.State;',
    ].join('\n'),
  }),
};

export type DiffLine = [sign: '+' | '-' | ' ', line: string];

/** The lines that change between two versions of a file. Lines are only added or edited, so one pass is enough. */
export function diffLines(before: string, after: string): DiffLine[] {
  const old = before.split('\n');
  const lines = after.split('\n');
  const kept = new Set(lines);
  const out: DiffLine[] = [];
  let i = 0;
  for (const line of lines) {
    for (let was = old[i]; was !== undefined && was !== line && !kept.has(was); was = old[++i]) {
      out.push(['-', was]);
    }
    if (old[i] === line) {
      out.push([' ', line]);
      i++;
    } else {
      out.push(['+', line]);
    }
  }
  for (const was of old.slice(i)) out.push(['-', was]);
  return out;
}
