import { resolve } from 'node:path';
import {
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  Tracer,
  TraceStore,
} from '@m4trix/tracing';

const path = resolve('tmp/assistant-app-traces');

/** Writes what the agents, the model and the tools do into files. */
export const tracer = Tracer.from(
  TraceStore.of({
    structureStoreAdapter: new FsStructureStoreAdapter({ path }),
    payloadStoreAdapter: new FsPayloadStoreAdapter({ path }),
  }),
);
