import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentNetwork } from '@m4trix/core';
import { toM4trixTracer } from '@m4trix/tracing';
import { tracer } from '../tracing/setup.js';
import { WORKSPACE } from '../workspace.js';
import { assistant } from './assistant-agent.js';
import { AgentMemory, FsAgentMemory } from './dependency-layers/agent-memory.js';
import { FileSystem, fileSystemIn } from './dependency-layers/file-system.js';
import { tavily, WebSearch } from './dependency-layers/web-search.js';
import { Reply } from './events.js';
import { subAgent } from './sub-agent.js';

const network = AgentNetwork.dependsOn(WebSearch, FileSystem, AgentMemory).setup(
  ({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(assistant).subscribe(mainChannel).publishTo(mainChannel);
    registerAgent(subAgent).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(Reply);
  },
  {
    consoleTracing: process.env.ASSISTANT_WITH_LOGS === '1',
    networkTracer: toM4trixTracer(tracer),
  },
);

/** Starts the agents. Once per process: every turn is a run of the same app. */
export async function startAssistant() {
  await mkdir(WORKSPACE, { recursive: true });
  return network.start({
    layers: {
      WebSearch: WebSearch.make(tavily(process.env.TAVILY_API_KEY)),
      FileSystem: FileSystem.make(fileSystemIn(WORKSPACE)),
      AgentMemory: AgentMemory.make(new FsAgentMemory(join(WORKSPACE, 'memory'))),
    },
    maxDuration: '1 hour', // a turn may wait for the user, who has 10 minutes for each command
  });
}

export type AssistantApp = Awaited<ReturnType<typeof startAssistant>>;
