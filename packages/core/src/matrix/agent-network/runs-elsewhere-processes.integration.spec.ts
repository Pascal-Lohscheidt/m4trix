// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { killScripts, startScript } from '../../script.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { serveStore } from './stores/remote-store.spec-helper.js';

/**
 * Processes of the operating system that have one store: one has the run, others follow it, write to
 * it, answer its agent and stop it, and each of them may be killed. What can happen between them
 * besides is in the specs named `…-elsewhere`, with processes that only seem to be some.
 */

const LEASE = 2_000;

/**
 * A process of a shop: its `clerk` asks before it sells, its `speaker` repeats what it is told. With
 * `recovery` it carries on the runs of those that are gone.
 */
const shop = (port: number, todo: string, { recovery = false } = {}) => `
  import { Schema as S } from 'effect';
  import { Agent, AgentNetwork, AgentNetworkEvent } from './index.js';
  import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';

  const textual = (name) => AgentNetworkEvent.of(name, S.Struct({ text: S.String }));
  const [Order, MayI, Answer, Sold] = ['order', 'may-i', 'answer', 'sold'].map(textual);
  const [Say, Said] = ['say', 'said'].map(textual);
  const clerk = Agent.of('clerk').listensTo([Order]).emits([MayI, Sold])
    .logic(async ({ triggerEvent, ask, emit }) => {
      const { text } = await ask(MayI.make(triggerEvent.payload), Answer);
      emit(Sold.make({ text }));
    });
  const speaker = Agent.of('speaker').listensTo([Say]).emits([Said])
    .logic(async ({ triggerEvent, emit }) => emit(Said.make(triggerEvent.payload)));

  const store = connectStore(${port});
  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of [clerk, speaker]) {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    }
  }, { store, name: 'shop', lease: ${LEASE} });
  const app = await network.start({ recovery: ${recovery} });
  const chat = { contextId: 'chat' };
  const told = ({ name, payload: { text } }) => [name.replace('m4trix:', ''), text].join(' ').trim();
  const note = (text) => console.log('> ' + text);
  const never = new Promise(() => {});
  ${todo}
  // Without app.stop(): nothing that asks for a run of another process may keep this one alive.
  store.disconnect();
`;

/** Has a run that waits for an answer. */
const sells = `
  const run = await app.start(Order.make({ text: 'book' }), { ...chat, runId: 'run-1' });
  note((await run.outcome()).status);
`;
/** Reads the conversation from its beginning, and does `then` with each event. */
const follows = (then: string) => `
  const [first] = (await app.history(chat).context()).events;
  console.log(told(first));
  for await (const event of app.events(chat, { after: first.meta })) {
    const { name, meta } = event;
    if (name === 'm4trix:run.queued') continue;
    console.log(told(event));
    ${then}
  }
`;

describe('a run of another process', () => {
  const closing: Array<() => Promise<void>> = [];
  afterEach(async () => {
    killScripts();
    for (const close of closing.splice(0)) await close();
  });

  /** One process has a run whose agent waits for an answer. */
  const open = async () => {
    const store = createInMemoryNetworkStore({ durable: true });
    if (!store.runs) throw new Error('the in-memory store has a ledger');
    const { port, close } = await serveStore({ ...store, runs: store.runs });
    closing.push(close);
    const start = (todo: string, how?: { readonly recovery: boolean }) =>
      startScript(shop(port, todo, how));
    const seller = await start(sells);
    const log = async (): Promise<string[]> => {
      const { events } = await store.readContext({ namespace: 'anonymous', contextId: 'chat' });
      return events.map(({ name, payload }) =>
        [name.replace('m4trix:', ''), (payload as { text?: string }).text].join(' ').trim(),
      );
    };
    const until = (event: string) =>
      expect.poll(log, { timeout: 15_000, interval: 10 }).toContain(event);
    await until('may-i book');
    return { seller, start, log, until };
  };
  const linesOf = (output: () => string): string[] => output().trim().split('\n');
  /**
   * What a process has read, and what it has noted besides. Its store may be gone while it still asks
   * for runs to carry on, and it says so.
   */
  const readBy = (output: () => string) =>
    linesOf(output).filter((line) => !/^(> |\[m4trix\]| +at )/.test(line));
  const notesOf = (output: () => string) => linesOf(output).filter((line) => line.startsWith('> '));

  it('is followed, written to and answered', async () => {
    const { seller, start, log } = await open();
    const other = await start(
      follows(`
        if (name === 'may-i') {
          globalThis.request = meta;
          await app.start(Say.make({ text: 'hi' }), { ...chat, whenBusy: 'steer' });
        }
        if (name === 'said') note(await app.reply(request, Answer.make({ text: 'yes' })));
        if (name === 'm4trix:run.completed') break;
      `),
    );
    expect(await other.exited).toBe(0);
    expect(await seller.exited).toBe(0);

    const whole = [
      ...['order book', 'may-i book', 'say hi', 'said hi'],
      ...['answer yes', 'sold yes', 'run.completed'],
    ];
    expect(await log()).toEqual(whole);
    expect(readBy(other.output)).toEqual(whole);
    expect(notesOf(other.output)).toEqual(['> true']);
    expect(linesOf(seller.output)).toEqual(['> completed']);
  }, 30_000);

  it('is cancelled', async () => {
    const { seller, start, log } = await open();
    const other = await start(`note(await app.cancel('run-1'));`);
    expect(await other.exited).toBe(0);
    expect(await seller.exited).toBe(0);
    expect(linesOf(other.output)).toEqual(['> true']);
    expect(linesOf(seller.output)).toEqual(['> cancelled']);
    expect(await log()).toEqual(['order book', 'may-i book', 'run.cancelled']);
  }, 30_000);

  it('ends for who follows it when its process is killed and none carries it on: what waited has its turn', async () => {
    const { seller, start, log } = await open();
    const other = await start(
      follows(`
        if (name === 'may-i') {
          app.start(Say.make({ text: 'hi' }), chat).then(async (run) => {
            note((await run.outcome()).status);
          });
          note('waits');
        }
        if (name === 'm4trix:run.completed') break;
      `),
    );
    await expect.poll(other.output, { timeout: 15_000 }).toContain('waits');
    seller.child.kill('SIGKILL');
    expect(await seller.exited).toBe(null);
    expect(await other.exited).toBe(0);

    const whole = ['order book', 'may-i book', 'run.failed', 'say hi', 'said hi', 'run.completed'];
    expect(await log()).toEqual(whole);
    expect(readBy(other.output)).toEqual(whole);
    expect(notesOf(other.output)).toEqual(['> waits', '> completed']);
    expect(other.output()).toContain('[m4trix] ended run run-1 as failed (abandoned)');
  }, 30_000);

  it('goes on for who follows it when its process is killed, whichever one carries it on', async () => {
    const { seller, start, log } = await open();
    const other = await start(
      follows(`
        if (name === 'may-i') {
          globalThis.request = meta;
          note('waits');
        }
        if (name === 'm4trix:run.recovered') {
          note(await app.reply(request, Answer.make({ text: 'yes' })));
        }
        if (name === 'm4trix:run.completed') break;
      `),
      { recovery: true },
    );
    await expect.poll(other.output, { timeout: 15_000 }).toContain('waits');
    await start('await never;', { recovery: true });
    seller.child.kill('SIGKILL');
    expect(await seller.exited).toBe(null);
    expect(await other.exited).toBe(0);

    const whole = [
      ...['order book', 'may-i book', 'run.recovered'],
      ...['answer yes', 'sold yes', 'run.completed'],
    ];
    expect(await log()).toEqual(whole);
    expect(readBy(other.output)).toEqual(whole);
    expect(notesOf(other.output)).toEqual(['> waits', '> true']);
  }, 30_000);

  it('goes on with what a process has sent it that is killed then', async () => {
    const { seller, start, log, until } = await open();
    const other = await start(`
      await app.start(Say.make({ text: 'hi' }), { ...chat, whenBusy: 'steer' });
      await never;
    `);
    await until('said hi');
    other.child.kill('SIGKILL');
    expect(await other.exited).toBe(null);

    const third = await start(
      follows(`
        if (name === 'may-i') note(await app.reply(meta, Answer.make({ text: 'yes' })));
        if (name === 'm4trix:run.completed') break;
      `),
    );
    expect(await third.exited).toBe(0);
    expect(await seller.exited).toBe(0);
    const whole = [
      ...['order book', 'may-i book', 'say hi', 'said hi'],
      ...['answer yes', 'sold yes', 'run.completed'],
    ];
    expect(await log()).toEqual(whole);
    expect(readBy(third.output)).toEqual(whole);
    expect(notesOf(third.output)).toEqual(['> true']);
  }, 30_000);
});
