import { S, Tool } from '@m4trix/core';
import { SubAgentTaskCompleted, SubAgentTaskFailed, SubAgentTaskRequested } from '../events.js';

export const spawnSubAgent = Tool.of({
  name: 'spawnSubAgent',
  description:
    'Delegate a complex task to a background sub-agent that can use the same web, filesystem, and memory tools. Waits up to one minute for the sub-agent to finish and returns its result.',
})
  .input(S.Struct({ prompt: S.String.annotate({ description: 'The task, in full' }) }))
  .output(S.Struct({ result: S.String }))
  .emits([SubAgentTaskRequested])
  .define(async ({ input, ask }) => {
    const reply = await ask(
      SubAgentTaskRequested.make({ prompt: input.prompt }),
      [SubAgentTaskCompleted, SubAgentTaskFailed],
      { timeout: '1 minute' },
    );
    if (SubAgentTaskFailed.is(reply)) throw new Error(reply.payload.error);
    return { result: reply.payload.result };
  });
