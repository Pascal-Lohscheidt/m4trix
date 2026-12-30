/**
 * Tool lists of real MCP servers, added up one after the other, in o200k tokens for each model call:
 * `all` with every tool in the prompt, `search` with `toolSearch`.
 */
export const SERVERS = [
  { server: 'GitHub', tools: 26, all: 3549, search: 274 },
  { server: 'Notion', tools: 50, all: 20713, search: 432 },
  { server: 'Playwright', tools: 75, all: 24792, search: 413 },
  { server: 'Supabase', tools: 112, all: 32264, search: 288 },
  { server: 'Filesystem', tools: 126, all: 33942, search: 324 },
  { server: 'GitLab', tools: 135, all: 35146, search: 350 },
  { server: 'Memory', tools: 144, all: 36093, search: 374 },
  { server: 'Slack', tools: 152, all: 36780, search: 379 },
];
