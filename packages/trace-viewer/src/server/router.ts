import {
  computeDatasetOverview,
  type DatasetExportFormat,
  DatasetExportGuardError,
  exportDataset,
  filterModelCalls,
  type ModelCall,
  type TraceViewerApi,
} from '@m4trix/tracing';
import { type AnyRouter, initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod';

export type TraceViewerContext = {
  traceViewerApi: TraceViewerApi;
};

const t = initTRPC.context<TraceViewerContext>().create({
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        exportRejections:
          error.cause instanceof DatasetExportGuardError ? error.cause.rejections : undefined,
      },
    };
  },
});

const labelValueSchema = z.union([z.string(), z.array(z.string())]);
const labelFilterSchema = z.record(z.string(), z.union([labelValueSchema, z.null()]));
const agentFilterSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

const listInput = z
  .object({
    limit: z.number().int().positive().max(500).optional(),
    cursor: z.string().optional(),
    status: z.enum(['running', 'success', 'error', 'cancelled']).optional(),
    projectId: z.string().optional(),
    labels: labelFilterSchema.optional(),
    hasTruncatedPayloads: z.boolean().optional(),
    keep: z.boolean().optional(),
  })
  .optional();

const annotationInput = z.object({
  traceId: z.string().min(1),
  annotation: z.record(z.string(), z.unknown()),
  merge: z.boolean().optional(),
});

const tagGroupDefinitionSchema = z.object({
  name: z.string().min(1),
  values: z.array(z.string()),
  multiple: z.boolean().optional(),
  defaultValue: z.string().optional(),
  description: z.string().optional(),
  builtIn: z.boolean().optional(),
});

const correctedOutputSchema = z.object({
  text: z.string().optional(),
  content: z.array(z.unknown()).optional(),
  toolCalls: z
    .array(
      z.object({
        id: z.string().optional(),
        name: z.string().min(1),
        args: z.unknown(),
      }),
    )
    .optional(),
  stopReason: z.string().optional(),
});

const exportFormatSchema = z.enum([
  'neutral-jsonl',
  'openai-sft-jsonl',
  'anthropic-sft-jsonl',
  'bedrock-sft-jsonl',
  'preference-jsonl',
]);

const MAX_COLLECT_PAGE_SIZE = 200;
const MAX_COLLECT_TRACES = 2000;

async function collectModelCalls(
  api: TraceViewerApi,
  input: {
    traceIds?: string[];
    projectId?: string;
    status?: 'running' | 'success' | 'error' | 'cancelled';
    labels?: Record<string, string | string[] | null>;
    hasTruncatedPayloads?: boolean;
    keep?: boolean;
    limit?: number;
    includeToolOutputs?: boolean;
    inlineMedia?: boolean;
  },
): Promise<{ calls: ModelCall[]; capped: boolean }> {
  let capped = false;
  let traceIds = input.traceIds;
  if (!traceIds || traceIds.length === 0) {
    const maxTraces = input.limit ?? 200;
    const collected: string[] = [];
    let cursor: string | undefined;

    while (collected.length < maxTraces) {
      const remaining = maxTraces - collected.length;
      const listed = await api.listTraces({
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.hasTruncatedPayloads !== undefined
          ? { hasTruncatedPayloads: input.hasTruncatedPayloads }
          : {}),
        ...(input.keep !== undefined ? { keep: input.keep } : {}),
        limit: Math.min(MAX_COLLECT_PAGE_SIZE, remaining),
        ...(cursor ? { cursor } : {}),
      });

      let overflowed = false;
      for (const trace of listed.traces) {
        if (collected.length >= maxTraces) {
          overflowed = true;
          break;
        }
        collected.push(trace.traceId);
      }

      if (overflowed || (collected.length >= maxTraces && Boolean(listed.nextCursor))) {
        capped = true;
        break;
      }
      if (!listed.nextCursor || listed.traces.length === 0) {
        break;
      }
      cursor = listed.nextCursor;
    }

    traceIds = collected;
  }

  const calls: ModelCall[] = [];
  for (const traceId of traceIds) {
    const traceCalls = await api.getModelCallsForTrace(traceId, {
      includeToolOutputs: input.includeToolOutputs,
      inlineMedia: input.inlineMedia,
    });
    calls.push(...traceCalls);
  }
  return { calls, capped };
}

const appRouterImpl = t.router({
  projects: t.router({
    getTagGroups: t.procedure
      .input(z.object({ projectId: z.string().optional() }).optional())
      .query(async ({ ctx, input }) => {
        return ctx.traceViewerApi.getProjectTagGroups(input?.projectId);
      }),
    putTagGroups: t.procedure
      .input(
        z.object({
          projectId: z.string().optional(),
          groups: z.array(tagGroupDefinitionSchema),
          updatedBy: z.string().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.traceViewerApi.putProjectTagGroups(input);
      }),
  }),
  traces: t.router({
    list: t.procedure.input(listInput).query(async ({ ctx, input }) => {
      return ctx.traceViewerApi.listTraces(input ?? {});
    }),
    getTree: t.procedure
      .input(z.object({ traceId: z.string().min(1) }))
      .query(async ({ ctx, input }) => {
        return ctx.traceViewerApi.getTraceTree(input.traceId);
      }),
    getPayload: t.procedure
      .input(z.object({ ref: z.string().min(1), inlineMedia: z.boolean().optional() }))
      .query(async ({ ctx, input }) => {
        return input.inlineMedia !== undefined
          ? ctx.traceViewerApi.getPayload<unknown>(input.ref, { inlineMedia: input.inlineMedia })
          : ctx.traceViewerApi.getPayload<unknown>(input.ref);
      }),
    patchAnnotation: t.procedure.input(annotationInput).mutation(async ({ ctx, input }) => {
      return ctx.traceViewerApi.patchTraceAnnotation(input);
    }),
    patchRunAnnotation: t.procedure
      .input(annotationInput.extend({ runId: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        return ctx.traceViewerApi.patchRunAnnotation(input);
      }),
    label: t.procedure
      .input(
        z.object({
          traceId: z.string().min(1),
          runId: z.string().min(1).optional(),
          group: z.string().min(1),
          value: z.union([labelValueSchema, z.null()]),
          author: z.string().optional(),
          note: z.string().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.traceViewerApi.label(input);
      }),
    bulkLabel: t.procedure
      .input(
        z.object({
          traceIds: z.array(z.string().min(1)).min(1).max(500),
          group: z.string().min(1),
          value: z.union([labelValueSchema, z.null()]),
          author: z.string().optional(),
          note: z.string().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.traceViewerApi.bulkLabel(input);
      }),
    setKeep: t.procedure
      .input(
        z.object({
          traceId: z.string().min(1),
          keep: z.boolean(),
          author: z.string().optional(),
          note: z.string().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.traceViewerApi.setTraceKeep(input);
      }),
    bulkSetKeep: t.procedure
      .input(
        z.object({
          traceIds: z.array(z.string().min(1)).min(1).max(500),
          keep: z.boolean(),
          author: z.string().min(1).max(200).optional(),
          note: z.string().max(1000).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.traceViewerApi.bulkSetTraceKeep(input);
      }),
    addCorrection: t.procedure
      .input(
        z.object({
          traceId: z.string().min(1),
          runId: z.string().min(1),
          output: correctedOutputSchema,
          author: z.string().min(1),
          note: z.string().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        return ctx.traceViewerApi.addCorrection(input);
      }),
    getModelCall: t.procedure
      .input(
        z.object({
          traceId: z.string().min(1),
          runId: z.string().min(1),
          includeToolOutputs: z.boolean().optional(),
          inlineMedia: z.boolean().optional(),
        }),
      )
      .query(async ({ ctx, input }) => {
        return ctx.traceViewerApi.getModelCall(input.traceId, input.runId, {
          includeToolOutputs: input.includeToolOutputs,
          inlineMedia: input.inlineMedia,
        });
      }),
    getModelCallsForTrace: t.procedure
      .input(
        z.object({
          traceId: z.string().min(1),
          includeToolOutputs: z.boolean().optional(),
          inlineMedia: z.boolean().optional(),
        }),
      )
      .query(async ({ ctx, input }) => {
        return ctx.traceViewerApi.getModelCallsForTrace(input.traceId, {
          includeToolOutputs: input.includeToolOutputs,
          inlineMedia: input.inlineMedia,
        });
      }),
    datasetOverview: t.procedure
      .input(
        z
          .object({
            traceIds: z.array(z.string().min(1)).max(500).optional(),
            projectId: z.string().optional(),
            status: z.enum(['running', 'success', 'error', 'cancelled']).optional(),
            labels: labelFilterSchema.optional(),
            hasTruncatedPayloads: z.boolean().optional(),
            keep: z.boolean().optional(),
            agent: agentFilterSchema.optional(),
            limit: z.number().int().positive().max(MAX_COLLECT_TRACES).optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        const { calls } = await collectModelCalls(ctx.traceViewerApi, {
          ...(input ?? {}),
          includeToolOutputs: false,
        });
        const filteredCalls =
          input?.agent !== undefined ? filterModelCalls(calls, { agent: input.agent }) : calls;
        return computeDatasetOverview(filteredCalls);
      }),
    exportDataset: t.procedure
      .input(
        z.object({
          traceIds: z.array(z.string().min(1)).max(500).optional(),
          projectId: z.string().optional(),
          status: z.enum(['running', 'success', 'error', 'cancelled']).optional(),
          labels: labelFilterSchema.optional(),
          hasTruncatedPayloads: z.boolean().optional(),
          keep: z.boolean().optional(),
          agent: agentFilterSchema.optional(),
          limit: z.number().int().positive().max(MAX_COLLECT_TRACES).optional(),
          format: exportFormatSchema,
          useCorrection: z.boolean().optional(),
          skipIneligible: z.boolean().optional(),
          inlineMedia: z.boolean().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const { calls, capped } = await collectModelCalls(ctx.traceViewerApi, {
          traceIds: input.traceIds,
          projectId: input.projectId,
          status: input.status,
          labels: input.labels,
          hasTruncatedPayloads: input.hasTruncatedPayloads,
          keep: input.keep,
          limit: input.limit,
          includeToolOutputs: true,
          inlineMedia: input.inlineMedia,
        });
        const hasExplicitTraceIds = Boolean(input.traceIds && input.traceIds.length > 0);
        const manifestFilter = hasExplicitTraceIds
          ? {
              traceIds: input.traceIds,
              ...(input.agent !== undefined ? { agent: input.agent } : {}),
            }
          : {
              ...(input.projectId ? { projectId: input.projectId } : {}),
              ...(input.status ? { status: input.status } : {}),
              ...(input.labels ? { labels: input.labels } : {}),
              ...(input.hasTruncatedPayloads !== undefined
                ? { hasTruncatedPayloads: input.hasTruncatedPayloads }
                : {}),
              ...(input.keep !== undefined ? { keep: input.keep } : {}),
              ...(input.agent !== undefined ? { agent: input.agent } : {}),
              ...(capped ? { capped: true } : {}),
            };
        try {
          return exportDataset(calls, {
            format: input.format as DatasetExportFormat,
            ...(Object.keys(manifestFilter).length > 0 ? { filter: manifestFilter } : {}),
            useCorrection: input.useCorrection,
            skipIneligible: input.skipIneligible,
          });
        } catch (err) {
          if (err instanceof DatasetExportGuardError) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: err.message,
              cause: err,
            });
          }
          throw err;
        }
      }),
  }),
});

export type AppRouter = typeof appRouterImpl;
/** Public router instance; typed as AnyRouter so .d.ts emit stays portable across TS/tRPC versions. */
export const appRouter: AnyRouter = appRouterImpl;
