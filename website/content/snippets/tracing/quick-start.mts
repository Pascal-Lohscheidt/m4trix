import { AssistantMessage, LoopAgent, S, Tool, UserMessage } from '@m4trix/core';
import { scriptedModel } from '@m4trix/core/testing';
import {
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  Tracer,
  TraceStore,
  toM4trixTracer,
} from '@m4trix/tracing';

const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order by its number' })
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String }))
  .define(async ({ input }) => ({ status: input.id === '1042' ? 'shipped' : 'not found' }));

const support = LoopAgent.of('support', {
  // Plays these turns, so you need no API key. Put your own model here.
  model: scriptedModel([
    { toolCalls: [{ toolName: 'find_order', input: { id: '1042' } }] },
    'Your order 1042 has shipped.',
  ]),
  tools: [findOrder],
});

// #region tracer
const path = './tmp/traces';
const tracer = Tracer.from(
  TraceStore.of({
    structureStoreAdapter: new FsStructureStoreAdapter({ path }),
    payloadStoreAdapter: new FsPayloadStoreAdapter({ path }),
  }),
);

const network = LoopAgent.network(support, {
  networkTracer: toM4trixTracer(tracer, { projectId: 'support-agent' }),
});
// #endregion tracer

const app = await network.start();
const { text } = await app.run(UserMessage.make({ text: 'Where is my order 1042?' }), {
  until: AssistantMessage,
});
console.log(text);
await app.stop(); // also waits until the trace is written
