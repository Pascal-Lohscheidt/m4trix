import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

declare function search(query: string, options: { signal: AbortSignal }): Promise<string[]>;
/** Your model call: answers with the text of the model. */
declare function llm(prompt: string): Promise<string>;

export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of(
  'answer',
  S.Struct({ text: S.String, confidence: S.Number }),
);

// #region own-event
export const SearchFailed = AgentNetworkEvent.of('search-failed', S.Struct({ query: S.String }));

const searcher = Agent.of('searcher')
  .listensTo([Question])
  .emits([Answer, SearchFailed])
  .logic(async ({ triggerEvent, emit, signal, fail }) => {
    const query = triggerEvent.payload.text.trim();
    if (query === '') return fail(new Error('The question is empty'));
    try {
      const hits = await search(query, { signal });
      emit(Answer.make({ text: `${hits.length} hits`, confidence: 1 }));
    } catch (error) {
      if (signal.aborted) throw error; // the run is over: nothing to report
      emit(SearchFailed.make({ query }));
    }
  });
// #endregion own-event

// #region validate
import { InvalidEventError } from '@m4trix/core';

const writer = Agent.of('writer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    let prompt = `${triggerEvent.payload.text}\nReply as JSON: { "text", "confidence" }`;
    for (let attempt = 1; ; attempt++) {
      try {
        const reply = await llm(prompt);
        emit(Answer.fromJson(JSON.parse(reply)));
        return;
      } catch (error) {
        if (attempt === 3) throw error;
        const problem =
          error instanceof InvalidEventError
            ? error.issues.map(({ path, message }) => `${path}: ${message}`).join('\n')
            : String(error);
        prompt += `\nYour last reply was refused:\n${problem}`;
      }
    }
  });
// #endregion validate

// #region policy
const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer, SearchFailed]).proxy(proxy.sse());
    registerAgent(searcher).subscribe(mainChannel).publishTo(client);
    registerAgent(writer).subscribe(mainChannel).publishTo(client);
    endsOn(Answer);
  },
  { onAgentError: 'continue' },
);
// #endregion policy

// #region run
import { RunEndedError } from '@m4trix/core';

const app = await network.start();

try {
  const { text } = await app.run(Question.make({ text: 'Which river is longest?' }), {
    until: Answer,
  });
  console.log(text);
} catch (error) {
  if (!(error instanceof RunEndedError)) throw error;
  // status: 'completed' | 'failed' | 'cancelled'; `cause` is what the agent threw.
  console.error(error.outcome.status, error.cause);
}
// #endregion run

// #region client
import { isRunEndEnvelope, RunLifecycleEvent } from '@m4trix/core';

export function onEvent(event: { name: string; payload: unknown }) {
  if (!isRunEndEnvelope(event)) return; // … one of your own events …
  if (event.name === RunLifecycleEvent.failed) {
    const { error } = event.payload;
    console.log(error.kind === 'limit-exceeded' ? `Over the ${error.limit} limit` : error.message);
  }
}
// #endregion client

// #region error-message
import { registerSSEStream } from '@m4trix/core';

/** An error whose message is meant for the user. */
export class UserError extends Error {
  override name = 'UserError';
}

const api = app.expose(
  registerSSEStream({
    triggerEvents: [Question],
    errorMessage: ({ name, message }) => (name === 'UserError' ? message : 'That did not work.'),
  }),
);
// #endregion error-message
console.log(api);
