import type { EventMeta } from './agent-network-event.js';

/** An event as it travels: its definition's name, where it belongs (`meta`) and its payload. */
export type Envelope = {
  name: string;
  meta: EventMeta;
  payload: unknown;
};

/** Identifies a run: its `runId` within a `contextId`. */
export type RunMeta = { runId: string; contextId: string };
