/** The characters tool names may have: safe in metrics, traces, logs and URLs. */
const AGENT_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** Throws (from `where`) unless `name` can name an agent or an aggregator. */
export function assertAgentName(name: string, where: string): void {
  // Untyped callers may leave it out: `test(undefined)` would match "undefined".
  if (typeof name === 'string' && AGENT_NAME_PATTERN.test(name)) return;
  throw new Error(
    `${where}: name must match ^[a-zA-Z0-9_-]{1,64}$ (letters, digits, underscores and dashes), ` +
      `got ${JSON.stringify(name)}`,
  );
}
