import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { userMessage } from '../chat/page-events.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { type NetworkTracer, noopNetworkTracer, noopRunTraceScope } from './network-tracer.js';

/** How the runtime ends the spans of the model calls and the tools of a run. */

const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** An app whose agent has a tool that `work`s; `ended` has the end of each span. */
async function start(script: ModelScript, work: (signal: AbortSignal) => Promise<string>) {
  const ended: string[] = [];
  const begun: string[] = [];
  const networkTracer: NetworkTracer = {
    ...noopNetworkTracer,
    onAgentInvokeStart: async () => ({
      ...noopRunTraceScope(),
      startRun: (type) => {
        begun.push(type);
        return {
          runId: crypto.randomUUID(),
          end: async (_output, error, options) => {
            ended.push(`${type}: ${options?.status ?? (error ? 'error' : 'ok')}`);
          },
        };
      },
    }),
  };
  const lookUp = Tool.of({ name: 'look_up', description: 'Looks something up' })
    .input(S.Struct({}))
    .output(S.String)
    .define(({ signal }) => work(signal));
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      registerAgent(LoopAgent.of('assistant', { model: scriptedModel(script), tools: [lookUp] }))
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    },
    {
      networkTracer,
      name: 'spans',
      store: createInMemoryNetworkStore({ durable: true }),
      logger: { warn: () => {}, error: () => {} },
    },
  );
  const app = await network.start();
  apps.push(app);
  const run = await app.start(userMessage('Hi'), { contextId: 'chat' });
  return { app, run, begun, ended };
}

const callsTool = { toolCalls: [{ toolName: 'look_up' }] };
/** Fails with the reason, as a `fetch` does. */
const untilAborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
const over = async () => 'done';

describe('a span', () => {
  test('of a call that fails ends with an error', async () => {
    const { run, ended } = await start(
      [callsTool, { error: new Error('no such model') }],
      async () => {
        throw new Error('nothing found');
      },
    );
    await run.outcome();
    expect(ended).toEqual(['llm: ok', 'tool: error', 'llm: error']);
  });

  test.each([
    'cancel',
    'stop',
  ] as const)('of a tool that is cut off by a %s ends as cancelled', async (by) => {
    const { app, run, begun, ended } = await start([callsTool, 'Done.'], untilAborted);
    await vi.waitFor(() => expect(begun).toEqual(['llm', 'tool']));
    await (by === 'cancel' ? run.cancel() : app.stop());
    await vi.waitFor(() => expect(ended).toEqual(['llm: ok', 'tool: cancelled']));
  });

  test.each([
    'cancel',
    'stop',
  ] as const)('of a model call that is cut off by a %s ends as cancelled', async (by) => {
    const { app, run, begun, ended } = await start(
      [callsTool, { waitFor: new Promise(() => {}) }],
      over,
    );
    await vi.waitFor(() => expect(begun).toEqual(['llm', 'tool', 'llm']));
    await (by === 'cancel' ? run.cancel() : app.stop());
    await vi.waitFor(() => expect(ended).toEqual(['llm: ok', 'tool: ok', 'llm: cancelled']));
  });
});
