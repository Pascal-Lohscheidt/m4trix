import { S, Tool } from '@m4trix/core';
import { SubAgentTaskCompleted, SubAgentTaskRequested } from '../events.js';

export const spawnSubAgent = Tool.of({
  name: 'spawnSubAgent',
  description:
    'Delegate a complex task to a background sub-agent that can use the same web, filesystem, and memory tools. It knows nothing of this conversation. Waits up to one minute for the sub-agent to finish and returns its result. Call it several times at once for tasks that do not depend on each other.',
})
  .input(S.Struct({ prompt: S.String.annotate({ description: 'The task, in full' }) }))
  .output(S.Struct({ result: S.String }))
  .emits([SubAgentTaskRequested])
  // A run of its own for each task. When it fails or takes too long, only this call fails.
  .define(({ input, run }) =>
    run(SubAgentTaskRequested.make({ prompt: input.prompt }), {
      until: SubAgentTaskCompleted,
      maxDuration: '1 minute',
    }),
  );
