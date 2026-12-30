/** A recorded LangGraph run, "returns". A script plays the model. All times in ms. */

export const END = 3100;
/** The orders API did not answer. */
export const TIMEOUT = 1970;

/** `row` 0 is the graph, 1 are its tools, 2 its model calls. */
export const STEPS = [
  { row: 0, name: 'classify', from: 13, to: 462 },
  { row: 0, name: 'find_order', from: 464, to: 2050 },
  { row: 0, name: 'check_policy', from: 2052, to: 2171 },
  { row: 0, name: 'write_reply', from: 2173, to: 3096 },
  { row: 1, name: 'get_order', from: 467, to: TIMEOUT, failed: true },
  { row: 1, name: 'get_order_from_cache', from: 1982, to: 2046 },
  { row: 1, name: 'check_return_policy', from: 2054, to: 2167 },
  { row: 2, name: 'claude-sonnet-5-5', from: 14, to: 454 },
  { row: 2, name: 'claude-sonnet-5-5', from: 2174, to: 3093 },
];

export const MOMENTS = [
  {
    from: 0,
    title: 'The question comes in.',
    text: 'The first step asks the model what it is about.',
  },
  { from: 462, title: 'It is about a return.', text: 'So the agent looks for the order.' },
  { from: 467, title: 'It asks the orders API.', text: 'And waits. Nothing comes back.' },
  {
    from: TIMEOUT,
    title: 'The orders API timed out after 1.5 s.',
    text: 'The code caught the error, and nobody was told.',
    failed: true,
  },
  {
    from: 2046,
    title: 'It takes an old order from the cache.',
    text: 'Delivered on 8 November 2025. The new lamp is not in there.',
  },
  {
    from: 2167,
    title: 'The policy says no.',
    text: '415 days are more than 30. That is right, for the wrong lamp.',
  },
  {
    from: 3093,
    title: 'The agent refused the return.',
    text: 'A timeout sent the agent to an old order in the cache. It applied the right policy to the wrong lamp.',
  },
];

/** What the agent knows from a time on: topic, order, delivered, may go back. */
export const FACTS = [
  { from: 454, text: 'return' },
  { from: 2046, text: 'A-2207, desk lamp', old: true },
  { from: 2046, text: '8 November 2025', old: true },
  { from: 2167, text: 'no, 415 of 30 days', old: true },
];
/** The customer sees the answer. */
export const ANSWERED = 3090;
