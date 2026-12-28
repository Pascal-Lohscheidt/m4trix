import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  DependencyLayer,
  NextEndpoint,
  registerSSEStream,
  S,
} from '@m4trix/core/matrix';
// #region runtime
import { Effect, Exit, Scope } from 'effect';
// #endregion runtime

/** Stands in for the OpenAI SDK: answers without a network call. */
class OpenAI {
  readonly answer = async (model: string, text: string): Promise<string> => `[${model}] ${text}`;
}

const MessageEvent = AgentNetworkEvent.of(
  'message',
  S.Struct({ message: S.String, role: S.String }),
);

const OpenAiLayer = DependencyLayer.of({
  name: 'OpenAi',
  config: S.Struct({ model: S.String }),
}).define<{ client: OpenAI }>();

const network = AgentNetwork.dependsOn([OpenAiLayer]).setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(
      Agent.of('assistant')
        .dependsOn([OpenAiLayer])
        .listensTo([MessageEvent])
        .emits([MessageEvent])
        .logic(async ({ triggerEvent, emit, layers }) => {
          const { client, config } = layers.OpenAi;
          const message = await client.answer(config.model, triggerEvent.payload.message);
          emit(MessageEvent.make({ message, role: 'assistant' }));
        })
        .produce({}),
    )
      .subscribe(mainChannel)
      .publishTo(client);
    endsOn(MessageEvent, (event) => event.payload.role === 'assistant');
  },
);

// #region runtime
export const layers = {
  OpenAi: OpenAiLayer.make({ client: new OpenAI(), config: { model: 'gpt-4o' } }),
};

// The agents run as long as this scope is open: here, as long as the server process.
const scope = Effect.runSync(Scope.make());

export const plane = Effect.runSync(network.run({ layers }).pipe(Scope.provide(scope)));

/** Stops the agents, e.g. on SIGTERM. */
export const stop = () => Effect.runPromise(Scope.close(scope, Exit.void));
// #endregion runtime

// #region route
const api = network.expose(
  registerSSEStream({
    channel: 'client',
    plane,
    layers,
    // On a shared plane, each request publishes its own start event.
    onRequest: ({ emitStartEvent, req, payload }) =>
      emitStartEvent({
        contextId: req.contextId ?? crypto.randomUUID(),
        runId: req.runId ?? crypto.randomUUID(),
        event: MessageEvent.make({
          message: (payload as { request?: string }).request ?? '',
          role: 'user',
        }),
      }),
  }),
);

export const POST = NextEndpoint.from(api).handler();
// #endregion route
