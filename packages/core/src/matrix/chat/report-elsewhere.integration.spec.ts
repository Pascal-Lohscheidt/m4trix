// @vitest-environment node
/**
 * A task in the background is over on one server, and the turn that its report goes into is on
 * another one. A page that opens the chat in between knows when nothing goes on any more.
 */
import { Schema as S } from 'effect';
import { afterEach, expect, test, vi } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { subAgentTool } from '../loop-agent/sub-agent-tool.js';
import { Tool } from '../tool.js';
import { chatEndpoint } from './chat-endpoint.js';
import { createChat } from './create-chat.js';
import { userMessage } from './page-events.js';
import { gate, saidIn } from './support-chat.spec-helper.js';
import { network } from './test-page.spec-helper.js';

const stops: Array<() => unknown> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

test('a page is told nothing of a report that waits, when a run on another server has it', async () => {
  const [found, looked, said] = [gate(), gate(), gate()];
  const store = createInMemoryNetworkStore({ durable: true });
  const research = subAgentTool('research', {
    description: 'Looks into a question',
    model: scriptedModel(() => ({ text: 'Found.', waitFor: found.opened })),
    background: true,
  });
  const look = Tool.of({ name: 'look', description: 'Looks around' })
    .input(S.Struct({}))
    .output(S.String)
    .define(async () => 'Nothing.');
  const model = scriptedModel((request) => {
    const text = saidIn(request);
    if (text === 'Cats?') return { toolCalls: [{ toolName: 'research', input: { task: 'cats' } }] };
    const hasLooked = JSON.stringify(request.messages).includes('step 1');
    if (text === 'Dogs?' && !hasLooked) {
      return { text: 'step 1', waitFor: looked.opened, toolCalls: [{ toolName: 'look' }] };
    }
    return { text: `re: ${text}`, ...(hasLooked && { waitFor: said.opened }) };
  });
  const start = async () => {
    const agent = LoopAgent.of('support', { model, tools: [research, look] });
    // A run that waits asks for its turn every two seconds.
    const app = await LoopAgent.network(agent, { store, name: 'chat' }).start();
    stops.unshift(() => app.stop());
    return { app, line: network(chatEndpoint(app).fetch) };
  };
  const [one, other] = [await start(), await start()];
  const chat = { contextId: '42' };
  const stored = async (name: string) => {
    const { events } = await one.app.history(chat).context();
    return events.filter((event) => event.name === name).length;
  };

  await (await one.app.start(userMessage('Cats?'), chat)).outcome();
  const turn = await other.app.start(userMessage('Dogs?'), chat);
  found.open();
  // The report is there by then.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  looked.open();
  await vi.waitFor(
    async () => expect(await stored('chat.task-finished')).toBeGreaterThan(0),
    9_000,
  );

  const page = createChat({ url: '/api/chat?chat=42', fetch: one.line.fetch, follow: true });
  stops.unshift(() => page.close());
  page.subscribe(() => {});
  await vi.waitFor(() => expect(page.getSnapshot().status).toBe('running'));
  said.open();
  await turn.outcome();
  await vi.waitFor(() => expect(page.getSnapshot().status).toBe('ready'), 8_000);
});
