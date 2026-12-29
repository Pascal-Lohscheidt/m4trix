import { Effect, Schema as S } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ChannelName } from '../identifiers/channel-name.js';
import { defineProxyKind, type ProxyExposeContext } from '../io/proxy-consumer.js';
import { Tool } from '../tool.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import type { RunHandle } from './run-options.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
const Note = AgentNetworkEvent.of('note', S.Struct({ by: S.String }));
const Token = AgentNetworkEvent.of('token', S.Struct({}), { transient: true });
const Seen = AgentNetworkEvent.of('seen', S.Struct({ agent: S.String }));

const takeNote = Tool.of({ name: 'take_note', description: 'Takes a note' })
  .input(S.Struct({}))
  .output(S.Void)
  .emits([Note])
  .define(({ emit }) => emit(Note.make({ by: 'tool' })));

const writer = Agent.of('writer')
  .listensTo([Asked])
  .emits([Note, Token])
  .tools(takeNote)
  .logic(async ({ emit, tools }) => {
    emit(Token.make({}));
    emit(Note.make({ by: 'agent' }));
    await tools.toTools()[0]?.execute({});
  });

/** Says which agent the notes it gets are from. */
const reader = Agent.of('reader')
  .listensTo([Note])
  .emits([Seen])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Seen.make({ agent: triggerEvent.meta.agentId ?? 'nobody' }));
  });

const watcher = Agent.of('watcher')
  .listensTo([Seen])
  .logic(async () => {});

const queue = defineProxyKind('queue');

const createNetwork = () => {
  const store = createInMemoryNetworkStore();
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      mainChannel.proxy(queue.onChannel());
      registerAgent(writer).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(reader).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(watcher).subscribe(mainChannel);
    },
    { store },
  );
  return { network, store };
};

/** The run's events up to the `count`th one named `last`. */
async function upTo(run: RunHandle, last: string, count = 1): Promise<Envelope[]> {
  const events: Envelope[] = [];
  let left = count;
  for await (const event of run.events()) {
    events.push(event);
    if (event.name === last && --left === 0) return events;
  }
  throw new Error(`the run ended without ${last}`);
}

const forged = { agentId: 'writer', toolCallId: 'call', sentAs: 'another run' };

describe('what the meta of an event says of where it is from', () => {
  test("names the agent an event is from, its tools' and transient ones included", async () => {
    const { network, store } = createNetwork();
    const app = await network.start();
    const run = await app.start(Asked.make({ text: '' }), { contextId: 'c' });
    const events = await upTo(run, 'seen', 2);
    await app.stop();

    const agents = events.map(({ name, meta }) => `${name}: ${meta.agentId}`).sort();
    expect(agents).toEqual([
      'asked: undefined',
      'note: writer',
      'note: writer',
      'seen: reader',
      'seen: reader',
      'token: writer',
    ]);
    // Agents see it, the store keeps it, and the run's end, the runtime's own, has none.
    const stored = await store.readRun({ namespace: 'anonymous', contextId: 'c' }, run.runId);
    expect(stored.map(({ name, meta }) => `${name}: ${meta.agentId}`)).toEqual([
      'asked: undefined',
      ...events
        .filter((e) => e.meta.agentId && e.name !== 'token')
        .map((e) => `${e.name}: ${e.meta.agentId}`),
      'm4trix:run.cancelled: undefined',
    ]);
    expect(stored.find((e) => e.name === 'seen')?.payload).toEqual({ agent: 'writer' });
  });

  test('is dropped from what is published on a plane', async () => {
    const { network, store } = createNetwork();
    const app = await network.start();
    const event = Note.makeBound({ runId: 'r', contextId: 'c', ...forged }, { by: 'me' });
    const { plane } = app;
    const channels = [...network.getChannels().values()];
    await Effect.runPromise(plane.publish(ChannelName('main'), event));
    await Effect.runPromise(
      plane.publishToChannels(channels, { ...event, payload: { by: 'me again' } }),
    );
    const storedOf = async (name: string) => {
      const stored = await store.readRun({ namespace: 'anonymous', contextId: 'c' }, 'r');
      return stored.filter((candidate) => candidate.name === name);
    };

    const notes = await storedOf('note');
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      for (const field of Object.keys(forged)) expect(note.meta).not.toHaveProperty(field);
    }
    // Agents are told the same.
    await vi.waitFor(async () =>
      expect((await storedOf('seen')).map(({ payload }) => payload)).toEqual([
        { agent: 'nobody' },
        { agent: 'nobody' },
      ]),
    );
    await app.stop();
    // The event of the publisher is left as it was.
    expect(event.meta.agentId).toBe('writer');
  });

  test('is dropped from what comes in through a handle or a custom proxy', async () => {
    const { network } = createNetwork();
    let proxy: Pick<ProxyExposeContext<never, object>, 'publishInbound'> | undefined;
    const app = await network.start();
    const handle = app.expose(
      queue.register({}, (context) => {
        proxy = context;
        return context.createInteractiveStream({});
      }),
    );
    const run = await app.start(Seen.make({ agent: '' }), { runId: 'r', contextId: 'c' });
    const meta = { runId: 'r', contextId: 'c', ...forged };

    expect(await proxy?.publishInbound({ name: 'note', meta, payload: { by: 'client' } })).toBe(
      true,
    );
    expect(await handle.publish({ name: 'note', meta, payload: { by: 'server' } })).toBe(true);

    const events = await upTo(run, 'note', 2);
    await app.stop();
    const notes = events.filter(({ name }) => name === 'note');
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      for (const field of Object.keys(forged)) expect(note.meta).not.toHaveProperty(field);
    }
  });
});
