import { Agent, AgentNetwork, AgentNetworkEvent, DependencyLayer, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
interface Orders {
  find(text: string): Promise<string>;
}
const Db = DependencyLayer.of({ name: 'Db' }).define<Orders>();

// #region helpers
import type { EmitPayload, EventEnvelope, LayersFromDeps, Principal } from '@m4trix/core';

type AnswerPayload = typeof Answer.payload.Type; // { readonly text: string }

/** The body of an agent, in a function of its own. */
export async function answer(context: {
  triggerEvent: EventEnvelope<typeof Question>;
  emit: (event: EmitPayload<typeof Answer>) => void;
  layers: LayersFromDeps<typeof Db>;
  principal: Principal | undefined;
}) {
  const payload: AnswerPayload = {
    text: await context.layers.Db.find(context.triggerEvent.payload.text),
  };
  context.emit(Answer.make(payload));
}

const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .dependsOn(Db)
  .logic(answer);
// #endregion helpers

// #region tracer
import { type NetworkTracer, noopNetworkTracer, noopRunTraceScope } from '@m4trix/core';

const starts = new Map<string, number>();

const timings: NetworkTracer = {
  ...noopNetworkTracer, // for the hooks you do not need
  async onRunStart({ runId }) {
    starts.set(runId, Date.now());
  },
  async onRunEnd({ runId }, error, options) {
    const ms = Date.now() - (starts.get(runId) ?? Date.now());
    starts.delete(runId);
    console.log(runId, options?.status, `${ms} ms`, error?.message ?? '');
  },
  async onAgentInvokeStart({ agentId, trigger }) {
    console.log(agentId, 'works on', trigger.name);
    return noopRunTraceScope(trigger.meta); // what the agent gets as `tracing`
  },
};
// #endregion tracer

const network = AgentNetwork.dependsOn(Db).setup(
  ({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(assistant).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(Answer);
  },
  { networkTracer: timings },
);
const app = await network.start({ layers: { Db: Db.make({ find: async (text) => text }) } });
const { plane } = app;
const main = network.getMainChannel();
if (!main) throw new Error('unreachable');
const channel = main.name;

// #region plane
import { Effect, Queue } from 'effect';

const firstEvent = Effect.gen(function* () {
  const events = yield* plane.subscribe(channel);
  yield* plane.publish(channel, {
    name: Question.name,
    meta: { runId: 'run-1', contextId: 'chat-1' },
    payload: { text: 'Hi' },
  });
  return yield* Queue.take(events);
}).pipe(Effect.scoped);
// #endregion plane
console.log(await Effect.runPromise(firstEvent));
