// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { killScripts, startScript } from '../../script.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { serveStore } from '../agent-network/stores/remote-store.spec-helper.js';

/**
 * Real processes that share a store, of which each is gone before the next one begins, or dies in the
 * middle: the one that asks, those that hear the decision, and one that comes later.
 */

/** A shop: `todo` has a `page()` that sends an event, and writes what comes of it line by line. */
const shop = (port: number, model: string, todo: string, rerunAfterCrash = '') => `
  import { Schema as S } from 'effect';
  import { chatEndpoint, LoopAgent, Tool } from './index.js';
  import { approvalDecided, followRun, userMessage } from './chat/index.js';
  import { scriptedModel } from './testing/index.js';
  import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';

  // The connection to the store keeps the process alive.
  const never = new Promise(() => {});
  const works = { until: Promise.resolve() };
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval()${rerunAfterCrash}
    .define(({ input, once }) =>
      once('refund', async ({ idempotencyKey }) => {
        console.log('refunding ' + JSON.stringify(input) + ' with the key ' + idempotencyKey);
        await works.until;
        return input.amount + ' refunded';
      }),
    );
  const model = scriptedModel(${model});
  const store = connectStore(${port});
  const network = LoopAgent.network(LoopAgent.of('support', { model, tools: [refund] }), {
    store,
    name: 'shop',
    lease: '1 second',
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const app = await network.start();
  const chat = chatEndpoint(app);
  const server = (url, init) => chat.fetch(new Request(new URL(url, 'http://shop'), init));
  const url = '/api/chat?chat=42';
  const send = async (event) => {
    for await (const { name, meta } of followRun(url, { start: event, fetch: server })) {
      if (!name.endsWith('-delta')) console.log(meta.runId + ' ' + name);
    }
  };
  const callOf = async () => {
    const { messages } = await (await server(url)).json();
    return messages[1].parts[0];
  };
  ${todo}
  await app.stop();
  store.disconnect();
`;

const ASKS = `{ toolCalls: [{ toolName: 'refund', input: { amount: 10 } }] }`;
const decides = (approved: boolean) => `
  const { toolCallId } = await callOf();
  await send(approvalDecided(toolCallId, ${approved}));
  console.log(JSON.stringify(await callOf()));
`;

describe('a person decides when the process that asked is gone', () => {
  const closing: Array<() => Promise<void>> = [];
  afterEach(async () => {
    killScripts();
    for (const close of closing.splice(0)) await close();
  });

  /** The store, with a question in it, and nobody who has asked it any more. */
  const askAndDie = async () => {
    const store = createInMemoryNetworkStore({ durable: true });
    if (!store.runs) throw new Error('the in-memory store has a ledger');
    const { port, close } = await serveStore({ ...store, runs: store.runs });
    closing.push(close);
    const asking = await startScript(
      shop(port, `[${ASKS}]`, `await send(userMessage('Refund me')); await never;`),
    );
    await expect.poll(asking.output, { timeout: 10_000 }).toContain('run.completed');
    asking.child.kill('SIGKILL');
    expect(await asking.exited).toBe(null);
    expect(asking.output()).toContain('chat.approval-requested');
    return port;
  };
  const linesOf = (output: string): string[] => output.split('\n').filter((line) => line !== '');
  const refundsIn = (...outputs: ReadonlyArray<() => string>): string[] =>
    outputs.flatMap((output) => linesOf(output()).filter((line) => line.startsWith('refunding')));

  it('runs the tool in one of those that hear of it, and tells each what came of it', async () => {
    const port = await askAndDie();
    const [one, other] = await Promise.all(
      [true, true].map((yes) => startScript(shop(port, `['Done.']`, decides(yes)))),
    );
    if (!one || !other) throw new Error('there are two');
    expect([await one.exited, await other.exited]).toEqual([0, 0]);
    const late = await startScript(shop(port, `['Again.']`, decides(false)));
    expect(await late.exited).toBe(0);

    expect(refundsIn(one.output, other.output, late.output)).toEqual([
      expect.stringContaining('refunding {"amount":10}'),
    ]);
    const [first, ...others] = [one, other, late].map(({ output }) =>
      linesOf(output()).filter((line) => !line.startsWith('refunding')),
    );
    for (const lines of others) expect(lines).toEqual(first);
    const run = first?.[0]?.split(' ')[0];
    expect(first).toEqual([
      `${run} chat.approval-decided`,
      `${run} chat.tool-started`,
      `${run} chat.tool-finished`,
      `${run} chat.assistant-message`,
      `${run} m4trix:run.completed`,
      expect.stringContaining('"output":"10 refunded"'),
    ]);
  }, 30_000);

  /** Another process hears the decision, and is gone while it gives the money back. */
  const refundAndDie = async (port: number, rerunAfterCrash?: string) => {
    const todo = `works.until = never; ${decides(true)}`;
    const dying = await startScript(shop(port, '[]', todo, rerunAfterCrash));
    await expect.poll(dying.output, { timeout: 10_000 }).toContain('refunding');
    dying.child.kill('SIGKILL');
    await dying.exited;
    return dying;
  };

  it('says that nobody knows whether the money went back when the process that did so has died', async () => {
    const port = await askAndDie();
    const dying = await refundAndDie(port);

    const next = await startScript(shop(port, `['I will look.']`, decides(true)));
    expect(await next.exited).toBe(0);
    expect(next.output()).toContain('m4trix:run.completed');
    // Without the text that tells the model.
    expect(next.output()).toMatch(/"state":"outcome-unknown","approved":true}$/m);
    expect(refundsIn(dying.output, next.output)).toHaveLength(1);
  }, 30_000);

  it('gives it back with the same key then, for a tool that says that it may run again', async () => {
    const port = await askAndDie();
    const dying = await refundAndDie(port, '.rerunAfterCrash(true)');

    const next = await startScript(
      shop(port, `['Done.']`, decides(true), '.rerunAfterCrash(true)'),
    );
    expect(await next.exited).toBe(0);
    expect(next.output()).toContain('m4trix:run.completed');
    expect(next.output()).toContain('"state":"done","approved":true,"output":"10 refunded"');
    const [first, second, ...more] = refundsIn(dying.output, next.output);
    expect(first).toMatch(/^refunding {"amount":10} with the key \w{64}$/);
    // Whoever pays knows the key, and does so once.
    expect([second, more]).toEqual([first, []]);
  }, 30_000);
});
