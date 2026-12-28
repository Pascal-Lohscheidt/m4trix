import { exec } from 'node:child_process';
import { S, Tool } from '@m4trix/core';
import { WORKSPACE } from '../../workspace.js';
import { CommandApprovalRequested, CommandApprovalResolved } from '../events.js';

export const runCommand = Tool.of({
  name: 'runCommand',
  description:
    'Run a shell command under the agent workspace (agent-tmp). Call this tool directly when a command is needed—the tool blocks and prompts the user in the CLI for approval before executing. Do not ask the user for permission in chat first. Returns stdout, stderr, and exit code, or that the user did not approve.',
})
  .input(
    S.Struct({
      command: S.String,
      reason: S.optional(
        S.String.annotate({ description: 'Short explanation shown in the CLI approval prompt' }),
      ),
    }),
  )
  .output(
    S.Struct({
      approved: S.Boolean,
      exitCode: S.optional(S.Number),
      stdout: S.optional(S.String),
      stderr: S.optional(S.String),
    }),
  )
  .emits([CommandApprovalRequested])
  .define(async ({ input: { command, reason }, ask, signal }) => {
    const { approved } = await ask(
      CommandApprovalRequested.make({ command, cwd: WORKSPACE, reason }),
      CommandApprovalResolved,
      { timeout: '10 minutes' },
    );
    return approved ? { approved, ...(await run(command, signal)) } : { approved };
  });

function run(command: string, signal: AbortSignal) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
    exec(command, { cwd: WORKSPACE, timeout: 120_000, signal }, (error, stdout, stderr) => {
      // A command that ran and failed is a result. One that was stopped or never ran is an error.
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ exitCode: error?.code ?? 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}
