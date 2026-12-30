/**
 * Measured on 30 December 2026: 10 model calls and 9 tool calls in each run, 5 runs at once, median.
 * Linux containers with 2 CPUs, tracing 0.16.0, viewer 0.25.0, LangGraph 1.8.2.
 */

/** The same run without and with tracing, in ms. */
export const SPEED = [
  { agent: 'm4trix agent', without: 1120, withTracing: 1123 },
  { agent: 'LangGraph agent', without: 1072, withTracing: 1272 },
];

/** `kill -9` after so many seconds, and the seconds at the end that were not in the trace. */
export const AFTER_KILL = [
  { agent: 'm4trix', after: 8, lost: 3.1 },
  { agent: 'LangGraph', after: 8, lost: 3.2 },
  { agent: 'm4trix', after: 13.5, lost: 3.5 },
  { agent: 'LangGraph', after: 13.5, lost: 3.4 },
  { agent: 'm4trix', after: 21, lost: 0.7 },
  { agent: 'LangGraph', after: 21, lost: 0.8 },
];
export const LONGEST_RUN = 21;

/** Seconds until the viewer has the newest 50 runs, out of so many. */
export const LIST = [
  { runs: 1000, time: 0.03 },
  { runs: 10_000, time: 0.26 },
  { runs: 50_000, time: 1.4 },
];
export const LONGEST_LIST = 1.4;
