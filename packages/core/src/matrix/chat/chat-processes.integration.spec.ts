// @vitest-environment node
/**
 * A chat whose requests get to any of several processes: what goes on in one of them is loaded, read
 * on and stopped in another one.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type ScriptedTurn, scriptedModel } from '../../testing/scripted-model.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { subAgentTool } from '../loop-agent/sub-agent-tool.js';
import { chatEndpoint } from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import { type ChatStartEvent, userMessage } from './page-events.js';
import type { StoredChat } from './stored-chat.js';
import { gate } from './support-chat.spec-helper.js';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

/** One conversation, and two processes. A model says what the script says, wherever it is asked. */
async function serve(script: ScriptedTurn[], { principal }: { principal?: { id: string } } = {}) {
  const store = createInMemoryNetworkStore({ durable: true });
  const left = [...script];
  const research = subAgentTool('research', {
    description: 'Looks into a question',
    model: scriptedModel(() => ({ text: 'Found.', waitFor: gate().opened })),
    background: true,
  });
  const model = scriptedModel(() => left.shift() ?? 'Nothing else.');
  const start = async () => {
    const network = AgentNetwork.setup(
      ({ mainChannel, proxy, registerAgent }) => {
        mainChannel.proxy(proxy.sse());
        const support = LoopAgent.of('support', { model, tools: [research] });
        registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
      },
      { name: 'chat', store, lease: '500 millis' },
    );
    const app = await network.start();
    stops.push(() => app.stop());
    const { fetch } = chatEndpoint(app, {
      whenBusy: 'steer',
      ...(principal && { auth: () => ({ allowed: true, principal }) }),
    });
    const ask = (method: string, query = '', init: RequestInit = {}, chat = '42') =>
      fetch(new Request(`http://test/api/chat?chat=${chat}${query}`, { method, ...init }));
    return {
      ask,
      load: async () => (await (await ask('GET')).json()) as StoredChat,
      send: (event: ChatStartEvent, run?: string, chat?: string) => {
        const headers = { 'content-type': 'application/json' };
        return ask('POST', run && `&run=${run}`, { headers, body: JSON.stringify(event) }, chat);
      },
      goOn: (lastEventId = '') =>
        ask('POST', '', { headers: { 'last-event-id': lastEventId }, body: '{}' }),
    };
  };
  return { model, one: await start(), other: await start() };
}

/** The names of the events of a stream, up to its end. */
const namesOf = async (response: Response): Promise<string[]> =>
  [...(await response.text()).matchAll(/^data: (.+)$/gm)].map(([, data]) => {
    const { name } = JSON.parse(data as string) as { name: string };
    return name;
  });

const says = ({ messages }: StoredChat) =>
  messages.map(({ parts }) =>
    parts.map((part) => (part.type === 'text' ? part.text : part.type)).join(),
  );

describe.each([
  ['everybody', {}],
  ['a user', { principal: { id: 'ann' } }],
])('a chat of %s in several processes', (_, options) => {
  test('is loaded in one while an answer comes in another one, and read on', async () => {
    const answer = gate();
    const { one, other } = await serve([{ text: 'Hello.', waitFor: answer.opened }], options);
    const first = namesOf(await one.send(userMessage('Hi')));
    const { lastEventId, ...chat } = await vi.waitFor(async () => {
      const loaded = await other.load();
      expect(loaded.lastEventId).toBeDefined();
      return loaded;
    });
    expect(says(chat)).toEqual(['Hi']);
    const rest = namesOf(await other.goOn(lastEventId));
    answer.open();
    // The words that it is made of stay where they are.
    expect(await rest).toEqual(['chat.assistant-message', 'm4trix:run.completed']);
    expect(await first).toEqual(expect.arrayContaining(await rest));
    expect(says(await other.load())).toEqual(['Hi', 'Hello.']);
  });

  test('DELETE stops what goes on in another one, named or not', async () => {
    const never = { text: 'Hello.', waitFor: gate().opened };
    const { one, other } = await serve([never, never], options);
    for (const run of ['run-1', undefined]) {
      const stream = namesOf(await one.send(userMessage('Hi'), run));
      const response = await other.ask('DELETE', run && `&run=${run}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ cancelled: true });
      expect((await stream).at(-1)).toBe('m4trix:run.cancelled');
    }
    expect((await other.ask('DELETE')).status).toBe(404);
    expect((await other.ask('DELETE', '&run=run-1')).status).toBe(404);
  });

  test('DELETE with the run of a message that is still on its way keeps it from beginning', async () => {
    const { one, other, model } = await serve(['Hello.'], options);
    // Nobody can know which chats there will be.
    expect((await other.ask('DELETE', '&run=run-2')).status).toBe(404);
    await namesOf(await one.send(userMessage('Hi'), 'run-1'));
    for (const server of [other, one]) {
      const response = await server.ask('DELETE', '&run=run-2');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ cancelled: true });
    }
    for (const server of [other, one]) {
      const response = await server.send(userMessage('Second'), 'run-2');
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'run_id_in_use' });
    }
    expect(says(await other.load())).toEqual(['Hi', 'Hello.']);
    expect(model.requests).toHaveLength(1);
  });

  test('DELETE does not reach a run of another chat', async () => {
    const never = { text: 'Hello.', waitFor: gate().opened };
    const { one, other, model } = await serve(['Hello.', never], options);
    await namesOf(await one.send(userMessage('Hi')));
    const stream = namesOf(await one.send(userMessage('Hi'), 'run-1', '43'));
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    expect((await other.ask('DELETE', '&run=run-1')).status).toBe(404);
    expect((await other.ask('DELETE', '&run=run-1', {}, '43')).status).toBe(200);
    expect((await stream).at(-1)).toBe('m4trix:run.cancelled');
  });

  test('DELETE with the run of a message stops the run in another one that has it', async () => {
    const [step, never] = [gate(), gate()];
    const turns = [
      { text: 'One.', waitFor: step.opened },
      { text: 'Two.', waitFor: never.opened },
    ];
    const { one, other, model } = await serve(turns, options);
    const streams = [namesOf(await one.send(userMessage('First'), 'run-1'))];
    streams.push(namesOf(await one.send(userMessage('Second'), 'run-2')));
    step.open();
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    expect((await other.ask('DELETE', '&run=run-2')).status).toBe(200);
    for (const names of await Promise.all(streams)) {
      expect(names.at(-1)).toBe('m4trix:run.cancelled');
    }
  });

  test('DELETE with a call stops its task, which goes on in another one', async () => {
    const turns = [{ toolCalls: [{ toolName: 'research', input: { task: 'cats' } }] }, 'Wait.'];
    const { one, other } = await serve(turns, options);
    await namesOf(await one.send(userMessage('Cats?')));
    const { toolCallId } = (await other.load()).messages[1]?.parts[0] as ChatToolPart;
    expect((await other.ask('DELETE', '&call=other')).status).toBe(404);
    expect((await other.ask('DELETE', `&call=${toolCallId}`)).status).toBe(200);
    await vi.waitFor(async () => {
      const [part] = (await other.load()).messages[1]?.parts ?? [];
      expect(part).toMatchObject({ background: 'failed' });
    });
  });
});
