/**
 * The network the landing page shows and replays. `scripts/record-agent-run.mts` runs it with
 * mocked model calls, and writes the recorded run together with the code of the regions below to
 * `src/data/agent-run.json`. So record it again after a change:
 *
 *   pnpm --filter website record:agents
 */
import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  DependencyLayer,
  EventAggregator,
  S,
} from '@m4trix/core';

// #region events
const Area = S.Literals(['logs', 'metrics', 'deploys']);

export const UserMessage = AgentNetworkEvent.of('user-message', S.Struct({ text: S.String }));
const Plan = AgentNetworkEvent.of('plan', S.Struct({ steps: S.Array(S.String) }));
const Investigate = AgentNetworkEvent.of(
  'investigate',
  S.Struct({ area: Area, question: S.String }),
);
const ToolCall = AgentNetworkEvent.of(
  'tool-call',
  S.Struct({ area: Area, tool: S.String, result: S.optional(S.String) }),
);
const Finding = AgentNetworkEvent.of('finding', S.Struct({ area: Area, summary: S.String }));
const FindingsReady = AgentNetworkEvent.of(
  'findings-ready',
  S.Struct({ findings: S.Array(Finding.payload) }),
);
export const ApprovalRequested = AgentNetworkEvent.of(
  'approval-requested',
  S.Struct({ action: S.String, reason: S.String }),
);
export const ApprovalResolved = AgentNetworkEvent.of(
  'approval-resolved',
  S.Struct({ approved: S.Boolean }),
);
// Transient: streamed to the browser, never stored in history.
const Chunk = AgentNetworkEvent.of('chunk', S.Struct({ delta: S.String }), { transient: true });
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
// #endregion events

// #region layers
type Area = typeof Area.Type;
type Findings = ReadonlyArray<typeof Finding.payload.Type>;

// What the agents need from outside. The server passes the real ones, a test passes mocks.
export const Llm = DependencyLayer.of({ name: 'Llm' }).define<{
  plan(problem: string): Promise<string[]>;
  questions(steps: string[]): Promise<Record<Area, string>>;
  query(area: Area, question: string): Promise<string>;
  summarize(area: Area, result: string): Promise<string>;
  chooseRollback(findings: Findings): Promise<{ deploy: string; reason: string }>;
  explain(findings: Findings, approved: boolean): AsyncIterable<string>;
}>();

export const Ops = DependencyLayer.of({ name: 'Ops' }).define<{
  searchLogs(query: string): Promise<string>;
  queryMetrics(query: string): Promise<string>;
  diffDeploy(query: string): Promise<string>;
  rollBack(deploy: string): Promise<void>;
}>();
// #endregion layers

// #region triage
export const triage = Agent.of('triage')
  .listensTo([UserMessage])
  .emits([Plan, Investigate])
  .dependsOn(Llm)
  .logic(async ({ triggerEvent, emit, layers }) => {
    const steps = await layers.Llm.plan(triggerEvent.payload.text);
    emit(Plan.make({ steps }));

    // Fan out: one event per area, picked up in parallel.
    const questions = await layers.Llm.questions(steps);
    for (const area of Area.literals) {
      emit(Investigate.make({ area, question: questions[area] }));
    }
  });
// #endregion triage

// #region investigators
const TOOLS = { logs: 'searchLogs', metrics: 'queryMetrics', deploys: 'diffDeploy' } as const;

const investigator = (area: Area) =>
  Agent.of(area)
    .listensTo([Investigate])
    .emits([ToolCall, Finding])
    .dependsOn(Llm, Ops)
    .logic(async ({ triggerEvent, emit, layers }) => {
      if (triggerEvent.payload.area !== area) return;

      const query = await layers.Llm.query(area, triggerEvent.payload.question);
      const tool = TOOLS[area];
      emit(ToolCall.make({ area, tool }));
      const result = await layers.Ops[tool](query);
      emit(ToolCall.make({ area, tool, result }));

      emit(Finding.make({ area, summary: await layers.Llm.summarize(area, result) }));
    });

export const logs = investigator('logs');
export const metrics = investigator('metrics');
export const deploys = investigator('deploys');
// #endregion investigators

// #region findings
// Fan in: gets every finding, and emits once, when the third one has come.
export const findings = EventAggregator.of('findings')
  .listensTo([Finding])
  .emits([FindingsReady])
  .emitWhen(async ({ history, triggerEvent }) => {
    const all = (await history.run()).filter(Finding.is);
    return all[2]?.meta.eventId === triggerEvent.meta.eventId;
  })
  .mapToEmit(async ({ history, emit }) => {
    const all = (await history.run()).filter(Finding.is);
    emit(FindingsReady.make({ findings: all.map((event) => event.payload) }));
  });
// #endregion findings

// #region remediator
export const remediator = Agent.of('remediator')
  .listensTo([FindingsReady])
  .emits([ApprovalRequested, Chunk, Answer])
  .dependsOn(Llm, Ops)
  .logic(async ({ triggerEvent, ask, emit, layers }) => {
    const { findings } = triggerEvent.payload;
    const { deploy, reason } = await layers.Llm.chooseRollback(findings);

    // Streams to the browser. The agent goes on when the person has answered.
    const { approved } = await ask(
      ApprovalRequested.make({ action: `Roll back deploy ${deploy}`, reason }),
      ApprovalResolved,
    );
    if (approved) await layers.Ops.rollBack(deploy);

    let text = '';
    for await (const delta of layers.Llm.explain(findings, approved)) {
      emit(Chunk.make({ delta }));
      text += delta;
    }
    emit(Answer.make({ text }));
  });
// #endregion remediator

const auditLog = Agent.of('auditLog').logic(async () => {});

// #region network
export const network = AgentNetwork.dependsOn(Llm, Ops).setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const work = createChannel('work');
    const client = createChannel('client').proxy(proxy.sse());

    registerAgent(triage).subscribe(mainChannel).publishTo(work).publishTo(client);
    for (const agent of [logs, metrics, deploys]) {
      registerAgent(agent).subscribe(work).publishTo(work).publishTo(client);
    }
    registerAgent(findings).subscribe(work).publishTo(work);
    registerAgent(remediator).subscribe(work).publishTo(client);

    // Listens to nothing in particular, so it gets every event on all three channels.
    registerAgent(auditLog).subscribe(mainChannel).subscribe(work).subscribe(client);

    // The run ends with the answer: m4trix:run.completed, then the stream closes.
    endsOn(Answer);
  },
);
// #endregion network
