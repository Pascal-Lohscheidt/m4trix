// #region events
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// The task, what the researcher notes on the way, and what it reports.
export const Research = AgentNetworkEvent.of('research', S.Struct({ task: S.String }));
export const PageRead = AgentNetworkEvent.of('page-read', S.Struct({ text: S.String }));
export const Findings = AgentNetworkEvent.of('findings', S.Struct({ summary: S.String }));
// #endregion events

/** Stands in for a model: it reads for 30,200 tokens, and sums up for 8,200. */
const callModel = async (prompt: string) => {
  const isReading = prompt.startsWith('Read');
  return {
    text: isReading ? 'Forty pages about the Rhine …' : 'the Rhine is 1,233 km long.',
    usage: {
      model: 'small-model',
      inputTokens: isReading ? 30_000 : 8_000,
      outputTokens: 200,
      costUsd: isReading ? 0.03 : 0.01,
    },
  };
};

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
  .logic(async ({ triggerEvent, emit, reportUsage }) => {
    // Your model, with as many calls as it needs. Here it takes two.
    const pages = await callModel(`Read about this: ${triggerEvent.payload.task}`);
    reportUsage(pages.usage);
    emit(PageRead.make({ text: pages.text }));

    const answer = await callModel(`Sum up these pages: ${pages.text}`);
    reportUsage(answer.usage);
    emit(Findings.make({ summary: answer.text }));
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
