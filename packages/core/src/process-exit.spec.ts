// @vitest-environment node
/**
 * What a network does to the process it runs in: a script that ran a network to its end exits by
 * itself (nothing the network started keeps it alive), and it stays up while a run is open. Each
 * script is bundled from the sources and runs in a Node process of its own.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, test } from 'vitest';

/** `asked` with 1 is answered; with 0 the agent waits until its run ends. */
const NETWORK = `
  import { Effect, Schema as S } from 'effect';
  import {
    Agent, AgentNetwork, AgentNetworkEvent, ChannelName, NextEndpoint, registerSSEStream,
  } from './matrix/index.js';

  const Asked = AgentNetworkEvent.of('asked', S.Struct({ n: S.Number }));
  const Answered = AgentNetworkEvent.of('answered', S.Struct({ n: S.Number }));
  const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(
      Agent.of('answerer').listensTo([Asked]).emits([Answered])
        .logic(async ({ triggerEvent, emit, signal }) => {
          if (triggerEvent.payload.n === 1) return emit(Answered.make({ n: 1 }));
          await new Promise((resolve) => signal.addEventListener('abort', resolve));
        })
        .produce({}),
    ).subscribe(mainChannel).publishTo(client);
    endsOn(Answered);
  });
  const endpoint = (options) => {
    const api = network.expose(registerSSEStream({ triggerEvents: [Asked], ...options }));
    const handler = NextEndpoint.from(api, {
      heartbeat: Infinity,
      requestToContextId: () => 'c',
      requestToRunId: () => 'r',
    }).handler();
    const ask = async (n) => {
      const url = 'http://t/?payload=' + encodeURIComponent(JSON.stringify({ n }));
      const text = await (await handler(new Request(url))).text();
      return text.match(/^event: .*$/gm).join();
    };
    return { api, ask };
  };
`;

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

/** Starts `script` (which sees the network above) in its own Node process. */
async function start(script: string) {
  const bundle = await build({
    stdin: {
      contents: `${NETWORK}\n${script}`,
      loader: 'ts',
      resolveDir: dirname(fileURLToPath(import.meta.url)),
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  const child = spawn(process.execPath, ['--input-type=module', '-']);
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  child.stdin.end(bundle.outputFiles[0]?.text);
  return {
    child,
    output: () => output,
    /** The exit code, once the process has ended by itself. */
    exited: once(child, 'exit').then(([code]) => code as number | null),
  };
}

describe('the process of a network', () => {
  test('exits by itself once a run on a plane has ended', async () => {
    const { exited, output } = await start(`
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const plane = yield* network.run();
        const meta = { runId: 'r', contextId: 'c' };
        yield* plane.publish(ChannelName('main'), Asked.makeBound(meta, { n: 1 }));
        const outcome = yield* plane.awaitRunEnd('r');
        console.log(outcome.status);
      })));
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('completed\n');
  });

  test('exits by itself once an endpoint has answered, whatever its time limits', async () => {
    const { exited, output } = await start(`
      const hour = { maxDuration: '1 hour', idleTimeout: '1 hour', reconnectWindow: '1 hour' };
      console.log(await endpoint(hour).ask(1));
    `);

    expect(await exited).toBe(0);
    expect(output()).toBe('event: answered,event: m4trix:run.completed\n');
  });

  test('stays up while a run without time limits is open, and exits once it is cancelled', async () => {
    const { child, exited, output } = await start(`
      const { api, ask } = endpoint({ maxDuration: Infinity, idleTimeout: Infinity });
      const answer = ask(0);
      process.on('SIGTERM', () => api.cancel('r'));
      console.log('open');
      console.log(await answer);
    `);
    await expect.poll(output, { timeout: 4_000 }).toBe('open\n');

    const stillUp = await Promise.race([
      exited.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), 300)),
    ]);
    expect(stillUp).toBe(true);

    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(output()).toBe('open\nevent: m4trix:run.cancelled\n');
  });
});
