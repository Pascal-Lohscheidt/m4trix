import { type ChatModel, S, Tool } from '@m4trix/core';
// #region context
import { LoopAgent } from '@m4trix/core';

// #endregion context
declare const model: ChatModel;
declare const smallModel: ChatModel;
declare const isAboutPrices: (text: string) => Promise<boolean>;
declare const audit: (entry: object) => Promise<void>;

const refund = Tool.of({ name: 'refund', description: 'Gives a customer their money back' })
  .input(S.Struct({ order: S.String, amount: S.Number }))
  .output(S.String)
  .define(({ input }) => `${input.amount} refunded`);

// #region context
export const support = LoopAgent.of('support', {
  model,
  contextTokens: 60_000,
  summaryModel: smallModel,
});
// #endregion context

// #region hooks
export const guarded = LoopAgent.of('support', {
  model,
  tools: [refund],

  // Answer without the model, or change what it is asked.
  beforeModel: async (_request, { conversation }) => {
    const newest = conversation.segments[conversation.segments.length - 1]?.data;
    if (newest?.kind === 'user' && (await isAboutPrices(newest.text))) {
      return { answer: 'I cannot talk about prices. Please write to sales.' };
    }
  },
  // Change an answer before anyone keeps it.
  afterModel: ({ content, ...answer }) => ({
    ...answer,
    content:
      typeof content === 'string'
        ? content
        : content.map((part) =>
            part.type === 'text' ? { ...part, text: part.text.replace(/\d{16}/g, '…') } : part,
          ),
  }),
  // Allow a call (return nothing), refuse it, change its input, or ask the user first.
  beforeTool: (call) => {
    const input = call.inputOf(refund); // typed, and only for calls of this tool
    if (input && input.amount > 500) return { block: 'More than 500 is for a manager to decide.' };
    if (input && input.amount > 50) return { needsApproval: `Give ${input.amount} back?` };
  },
  // See, or change, what a tool returned.
  afterTool: async (call, result, { principal }) => {
    await audit({ user: principal?.id, tool: call.toolName, failed: result.isError });
  },
});
// #endregion hooks

// #region output
const triage = LoopAgent.of('triage', {
  model,
  system: 'Sort the message of a customer.',
  output: S.Struct({ topic: S.Literals(['order', 'refund', 'other']), urgent: S.Boolean }),
});
// #endregion output

export { triage };
