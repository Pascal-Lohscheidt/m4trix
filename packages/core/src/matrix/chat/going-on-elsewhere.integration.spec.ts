// @vitest-environment node
/** Which runs of a chat go on on another server, as the newest events of the chat and the store say. */
import { Schema as S } from 'effect';
import { afterEach, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { goingOnElsewhere } from './chat-stream.js';
import { gate } from './support-chat.spec-helper.js';

const Count = AgentNetworkEvent.of('count', S.Struct({ to: S.Int }));
const Dig = AgentNetworkEvent.of('dig', S.Struct({ to: S.Int, isDetached: S.Boolean }));
const Counted = AgentNetworkEvent.of('counted', S.Struct({ value: S.Int }));
const Done = AgentNetworkEvent.of('done', S.Struct({}));

const stops: Array<() => unknown> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

test.each([
  ['the run that waits for it', { isDetached: false, goesOn: 'lead' }],
  ['itself when it is detached', { isDetached: true, goesOn: 'counter' }],
])('many events of a run begun in another one stand for %s', async (_, { isDetached, goesOn }) => {
  const store = createInMemoryNetworkStore({ durable: true });
  const enough = gate();
  const counter = Agent.of('counter')
    .listensTo([Count])
    .emits([Counted, Done])
    .logic(async ({ triggerEvent, emit }) => {
      for (let value = 0; value < triggerEvent.payload.to; value++) emit(Counted.make({ value }));
      await enough.opened;
      emit(Done.make({}));
    });
  const lead = Agent.of('lead')
    .listensTo([Dig])
    .emits([Count, Done])
    .logic(async ({ triggerEvent, emit, run, start }) => {
      const { to } = triggerEvent.payload;
      const options = { contextId: triggerEvent.meta.contextId, runId: 'counter' };
      const beside = { ...options, detached: true, whenBusy: 'parallel' } as const;
      if (isDetached) await start(Count.make({ to }), beside);
      else await run(Count.make({ to }), { ...options, until: Done });
      await enough.opened;
      emit(Done.make({}));
    });
  const server = async () => {
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        for (const agent of [lead, counter]) {
          registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
        }
      },
      { store, name: 'chat' },
    );
    const app = await network.start();
    stops.unshift(() => app.stop());
    return app;
  };
  const [one, other] = [await server(), await server()];
  const chat = { contextId: '42', principal: undefined };
  const find = async () => {
    const { events } = await other.history(chat).context({ limit: 100 });
    return goingOnElsewhere(other, chat, events, []);
  };

  const run = await one.start(Dig.make({ to: 150, isDetached }), { ...chat, runId: 'lead' });
  await vi.waitFor(async () => {
    const { events } = await other.history(chat).context({ names: ['counted'] });
    expect(events).toHaveLength(150);
  });
  expect(await find()).toEqual([goesOn]);

  enough.open();
  await run.outcome();
  await vi.waitFor(async () => expect(await find()).toEqual([]));
});
