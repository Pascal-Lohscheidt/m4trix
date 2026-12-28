import { Schema as S } from 'effect';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import type { SubAgentTool } from '../loop-agent/sub-agent-tool.js';
import { Tool } from '../tool.js';

/** A promise that a test resolves: for a model that waits in the middle of its answer. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A call of the tool that needs an approval. */
export const refunds = (amount: number) => ({
  toolName: 'refund',
  input: { amount },
  toolCallId: `r${amount}`,
});

/**
 * An agent that answers with the script, and has a tool that needs an approval, and `more`. Those
 * with one `name` on one store have their conversations together.
 */
export function supportChat(
  script: ModelScript,
  store: AgentNetworkStore = createInMemoryNetworkStore(),
  more: ReadonlyArray<SubAgentTool> = [],
  name?: string,
) {
  const refunded: number[] = [];
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval()
    .define(({ input }) => {
      refunded.push(input.amount);
      return `${input.amount} refunded`;
    });
  const model = scriptedModel(script);
  const network = LoopAgent.network(LoopAgent.of('support', { model, tools: [refund, ...more] }), {
    store,
    ...(name !== undefined && { name }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  return { network, model, refunded, store };
}
