// @vitest-environment node
/**
 * Cloudflare Workers allow no timer, no random value and no request while a module is loaded. So
 * whatever people make at the top of a file does without: importing this package, agents, stores,
 * networks and endpoints. It runs in a Node process of its own, as here all of it is loaded already.
 */
import { afterEach, expect, test } from 'vitest';
import { killScripts, startScript } from './script.spec-helper.js';

afterEach(killScripts);

/**
 * An agent, a loop agent with a tool, stores that several processes share, and an endpoint for each,
 * as at the top of a file.
 */
const FILE = `
  const {
    Agent, AgentNetwork, AgentNetworkEvent, chatEndpoint, createInMemoryNetworkStore,
    createPostgresStore, FetchEndpoint, LoopAgent, registerSSEStream, S, Tool,
  } = await import('./index.js');
  const { scriptedModel } = await import('./testing/index.js');

  const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
  const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String }));
  const shout = Tool.of({ name: 'shout', description: 'Writes in capitals' })
    .input(S.Struct({ text: S.String }))
    .timeout('5 seconds')
    .define(({ input }) => input.text.toUpperCase());
  createPostgresStore({ query: async () => ({ rows: [] }) });
  const shared = { store: createInMemoryNetworkStore({ durable: true }), name: 'shared' };
  const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse());
    const answerer = Agent.of('answerer').listensTo([Asked]).emits([Answered]).tools(shout)
      .concurrency(2)
      .logic(async ({ triggerEvent, emit, tools }) => {
        emit(Answered.make({ text: await tools.get(shout).execute(triggerEvent.payload) }));
      });
    registerAgent(answerer).subscribe(mainChannel).publishTo(client);
    endsOn(Answered);
  }, shared);
  const ask = FetchEndpoint.from(network.expose(registerSSEStream({ triggerEvents: [Asked] })), {
    requestToContextId: () => 'c',
  }).handler();

  const support = LoopAgent.of('support', {
    model: scriptedModel([{ text: 'Hello.' }]),
    tools: [shout],
  });
  const chat = chatEndpoint(() => LoopAgent.network(support, { ...shared, name: 'support' }).start());
`;

test('nothing that people make at the top of a file needs a timer, a random value or a request', async () => {
  const { exited, output } = await startScript(`
    const forbidden = [
      [globalThis, ['fetch', 'setTimeout', 'setInterval', 'setImmediate']],
      [crypto, ['randomUUID', 'getRandomValues']],
    ].flatMap(([owner, names]) => names.map((name) => ({ owner, name, allowed: owner[name] })));
    for (const { owner, name } of forbidden) {
      owner[name] = () => { throw new Error(name + ' while a module is loaded'); };
    }
    ${FILE}
    for (const { owner, name, allowed } of forbidden) owner[name] = allowed;

    const post = (url, body) => new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    console.log((await (await ask(post('http://t/', { text: 'hi' }))).text()).includes('"HI"'));
    console.log((await chat.fetch(new Request('http://t/?chat=one'))).status);
    process.exit(0);
  `);

  await exited;
  expect(output()).toBe('true\n200\n');
});
