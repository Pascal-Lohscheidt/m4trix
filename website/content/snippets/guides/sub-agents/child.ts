// #region events
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// The task, what the researcher notes on the way, and what it reports.
export const Research = AgentNetworkEvent.of('research', S.Struct({ task: S.String }));
export const PageRead = AgentNetworkEvent.of('page-read', S.Struct({ text: S.String }));
export const Findings = AgentNetworkEvent.of('findings', S.Struct({ summary: S.String }));
// #endregion events

// #region agents
export const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Research, Answer])
  .logic(async ({ triggerEvent, run, emit }) => {
    const { summary } = await run(Research.make({ task: triggerEvent.payload.text }), {
      until: Findings,
      maxTokens: 200_000,
      maxDuration: '5 minutes',
    });
    emit(Answer.make({ text: `In short: ${summary}` }));
  });

export const researcher = Agent.of('researcher')
  .listensTo([Research])
  .emits([PageRead, Findings])
  .logic(async ({ emit, reportUsage }) => {
    // Your model works on `task` here, with as many steps and pages as it needs.
    emit(PageRead.make({ text: 'Forty pages about the Rhine …' }));
    reportUsage({ model: 'small-model', inputTokens: 38_000, outputTokens: 400, costUsd: 0.04 });
    emit(Findings.make({ summary: 'the Rhine is 1,233 km long.' }));
  });
// #endregion agents

// #region wiring
export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());

    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    // A child run begins on the main channel, so that is where its agents listen.
    registerAgent(researcher).subscribe(mainChannel).publishTo(mainChannel);

    endsOn(Answer);
  },
);
// #endregion wiring

// #region scenario
export const scenario = {
  start: Question.make({ text: 'How long is the Rhine?' }),
};
// #endregion scenario
