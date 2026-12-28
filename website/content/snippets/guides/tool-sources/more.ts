import { readdir, readFile } from 'node:fs/promises';
import {
  type CodeSandbox,
  codeTool,
  type McpClient,
  type McpToolSource,
  mcpTools,
  skills,
  skillsFromDirectory,
  Tool,
  type ToolSource,
  toolSearch,
} from '@m4trix/core';
import type { Client } from '@modelcontextprotocol/client';

declare const github: McpToolSource;
declare const sandbox: CodeSandbox;
declare const client: Client;
declare const jira: ToolSource;
declare const connect: (userId: string) => McpClient;
declare const fetchWeather: (city: string, signal: AbortSignal) => Promise<{ degrees: number }>;

// #region json-schema
const weather = Tool.fromJsonSchema({
  name: 'weather',
  description: 'The weather in a city, now',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', minLength: 1 } },
    required: ['city'],
  },
  execute: ({ input, signal }) => fetchWeather(String(input.city), signal),
});
// #endregion json-schema

// #region optional
/** The tools of a source, or none while it cannot be asked. */
const ifThere =
  (source: ToolSource): ToolSource =>
  async (ctx) => {
    try {
      return await source(ctx);
    } catch (error) {
      ctx.signal.throwIfAborted(); // the run has ended: that is no reason to go on
      console.warn('Going on without some tools', error);
      return [];
    }
  };
// #endregion optional

// #region per-user
const byUser = new Map<string, McpToolSource>();

/** The GitHub tools of whoever the run is for, with their own client. */
const githubOfUser: ToolSource = (ctx) => {
  if (!ctx.principal) return [];
  const { id } = ctx.principal;
  const source = byUser.get(id) ?? mcpTools(connect(id), { prefix: 'github' });
  byUser.set(id, source);
  return source(ctx);
};
// #endregion per-user

// #region patient
const patient: McpClient = {
  listTools: (params, options) => client.listTools(params, options),
  callTool: (params, options) => client.callTool(params, { ...options, timeout: 300_000 }),
};
// #endregion patient

// #region search
const search = toolSearch({ tools: [github, jira] });
// #endregion search

// #region skills
const ourSkills = skills(skillsFromDirectory({ dir: './skills', readdir, readFile }));
// #endregion skills

// #region code
const code = codeTool({ tools: [github, weather], run: sandbox });
// #endregion code

export { code, githubOfUser, ifThere, ourSkills, patient, search, weather };
