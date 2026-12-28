import { Agent, AgentNetwork, AgentNetworkEvent, EventAggregator, S } from '@m4trix/core';

declare const openai: {
  stream(prompt: string, options: { signal: AbortSignal }): AsyncIterable<string>;
};

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// #region generator
/** The steps of thinking, one after the other; the conclusion is what it returns. */
async function* think(problem: string, signal: AbortSignal): AsyncGenerator<string, string> {
  let text = '';
  for await (const delta of openai.stream(problem, { signal })) {
    text += delta;
    yield delta;
  }
  return text.split('\n').at(-1) ?? '';
}
// #endregion generator

// #region tokens
const Token = AgentNetworkEvent.of(
  'token',
  S.Struct({ delta: S.String }),
  { transient: true }, // streamed, never stored
);

const thinker = Agent.of('thinker')
  .listensTo([Question])
  .emits([Token, Answer])
  .logic(async ({ triggerEvent, emit, signal }) => {
    const thoughts = think(triggerEvent.payload.text, signal);
    let step = await thoughts.next();
    for (; !step.done; step = await thoughts.next()) emit(Token.make({ delta: step.value }));
    emit(Answer.make({ text: step.value }));
  });
// #endregion tokens

// #region aggregator
const Chunk = AgentNetworkEvent.of('chunk', S.Struct({ text: S.String, last: S.Boolean }));
const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));

const joinChunks = EventAggregator.of('join-chunks')
  .listensTo([Chunk])
  .emits([Message])
  .emitWhen(({ triggerEvent }) => triggerEvent.payload.last)
  .mapToEmit(async ({ history, emit }) => {
    const chunks = (await history.run()).filter(Chunk.is);
    emit(Message.make({ text: chunks.map((chunk) => chunk.payload.text).join('') }));
  });
// #endregion aggregator

const chunker = Agent.of('chunker')
  .listensTo([Answer])
  .emits([Chunk])
  .logic(async ({ triggerEvent, emit }) => {
    const words = triggerEvent.payload.text.split(' ');
    for (const [i, text] of words.entries()) {
      emit(Chunk.make({ text, last: i === words.length - 1 }));
    }
  });

export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent }) => {
    // #region client
    const client = createChannel('client')
      .events([Token, Answer]) // nothing else gets onto this channel
      .proxy(proxy.sse());
    // #endregion client
    registerAgent(thinker).subscribe(mainChannel).publishTo(client).publishTo(mainChannel);
    // #region aggregator

    registerAgent(joinChunks).subscribe(mainChannel).publishTo(mainChannel);
    // #endregion aggregator
    registerAgent(chunker).subscribe(mainChannel).publishTo(mainChannel);
  },
);
export { Message, Question };
