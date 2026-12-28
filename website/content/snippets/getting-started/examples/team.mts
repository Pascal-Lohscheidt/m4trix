import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  ApprovalRequested,
  AssistantMessage,
  LoopAgent,
  S,
  Tool,
  UserMessage,
} from '@m4trix/core';
import { scriptedModel } from '@m4trix/core/testing';

// What the chat asks the returns desk, and what it gets back.
const ReturnCheck = AgentNetworkEvent.of('return-check', S.Struct({ orderId: S.String }));
const ReturnDecision = AgentNetworkEvent.of(
  'return-decision',
  S.Struct({ allowed: S.Boolean, reason: S.String }),
);

// The returns desk: an agent of its own. It could call a model, a database or another agent.
const returnsDesk = Agent.of('returns-desk')
  .listensTo([ReturnCheck])
  .emits([ReturnDecision], { reply: true })
  .logic(async ({ triggerEvent, emit }) => {
    const allowed = triggerEvent.payload.orderId === '1042';
    const reason = allowed ? 'bought 5 days ago' : 'older than 30 days';
    emit(ReturnDecision.make({ allowed, reason }));
  });

// For the model, the other agent is a tool like any other.
const checkReturn = Tool.of({
  name: 'check_return',
  description: 'Says whether an order can be returned',
})
  .input(S.Struct({ orderId: S.String }))
  .output(ReturnDecision.payload)
  .emits([ReturnCheck])
  .define(({ input, ask }) => ask(ReturnCheck.make(input), ReturnDecision));

// The chat. The script plays a model that asks the desk, and then answers.
const support = LoopAgent.of('support', {
  model: scriptedModel([
    { toolCalls: [{ toolName: 'check_return', input: { orderId: '1042' } }] },
    'Yes, you can send it back: you bought it 5 days ago.',
  ]),
  system: 'You are the support agent of a book shop.',
  tools: [checkReturn],
});

// Nobody had to change for this one: it listens to what is there already.
const returnsLog = Agent.of('returns-log')
  .listensTo([ReturnDecision])
  .logic(async ({ triggerEvent }) => {
    console.log('[log]', triggerEvent.payload);
  });

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const desk = createChannel('desk').events([ReturnCheck, ReturnDecision]);
    const client = createChannel('client').proxy(proxy.sse());

    registerAgent(support).subscribe(mainChannel).publishTo(client).publishTo(desk);
    registerAgent(returnsDesk).subscribe(desk).publishTo(desk);
    registerAgent(returnsLog).subscribe(desk);

    endsOn(AssistantMessage);
    endsOn(ApprovalRequested);
  },
);

const app = await network.start();
const { text } = await app.run(UserMessage.make({ text: 'Can I return order 1042?' }), {
  until: AssistantMessage,
});
console.log(text);
await app.stop();
