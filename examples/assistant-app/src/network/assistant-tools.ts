import { agentMemoryTools } from './tools/agent-memory.tool.js';
import { fileSystemTools } from './tools/file-system.tool.js';
import { readWebPage } from './tools/read-web-page.tool.js';
import { webSearch } from './tools/web-search.tool.js';

/** What both the assistant and its sub-agent can do. */
export const sharedTools = [
  webSearch,
  readWebPage,
  ...fileSystemTools,
  ...agentMemoryTools,
] as const;
