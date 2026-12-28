import { initTRPC } from '@trpc/server';
import { z } from 'zod';
import {
  CommandApprovalRequested,
  CommandApprovalResolved,
  Prompt,
  ReplyDelta,
  ToolFinished,
  ToolStarted,
} from '../network/events.js';
import type { AssistantApp } from '../network/network.js';

const t = initTRPC.context<{ app: AssistantApp }>().create({
  jsonl: { pingMs: 1000 },
});

/** Everybody is the same user: this server only listens to your own machine. */
export const appRouter = t.router({
  health: t.router({
    ping: t.procedure.query(() => ({ ok: true })),
  }),
  chat: t.router({
    /** Runs a turn and yields what happens in it. It stops when the client goes away. */
    send: t.procedure
      .input(z.object({ text: z.string().min(1), contextId: z.string().min(1) }))
      .mutation(async function* ({ input, ctx, signal }) {
        const run = await ctx.app.start(Prompt.make({ text: input.text }), {
          contextId: input.contextId,
          signal,
        });
        yield* run.events([ReplyDelta, ToolStarted, ToolFinished, CommandApprovalRequested], {
          children: true, // what the sub-agents do, too
        });

        const outcome = await run.outcome();
        if (outcome.status === 'failed') throw new Error(outcome.payload.error.message);
      }),
    /** The answer to a `CommandApprovalRequested`. `false` when its turn is already over. */
    resolveCommandApproval: t.procedure
      .input(
        z.object({
          /** The `meta` of the request. */
          to: z.object({ runId: z.string(), correlationId: z.string().optional() }),
          approved: z.boolean(),
        }),
      )
      .mutation(({ input, ctx }) =>
        ctx.app.reply(input.to, CommandApprovalResolved.make({ approved: input.approved })),
      ),
  }),
});

export type AppRouter = typeof appRouter;
