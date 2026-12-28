// #region host
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CodeSandbox } from '@m4trix/core';

const FLAGS = ['--no-prompt', '--no-remote', '--no-npm', '--no-config', '--no-lock'];
const MAX_BYTES = 10_000_000;

export const sandbox: CodeSandbox = (code, { call, signal }) =>
  new Promise((resolve, reject) => {
    // Deno without any `--allow-…` has no network, no files, no environment and no processes.
    const deno = spawn(
      'deno',
      ['run', ...FLAGS, '--v8-flags=--max-old-space-size=128', 'sandbox-runner.js'],
      {
        env: { PATH: process.env.PATH }, // none of your keys
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 30_000,
        signal, // also aborted once the code has ended, so no process is left
        killSignal: 'SIGKILL',
      },
    );
    deno.on('error', reject);
    deno.on('close', () => reject(new Error('The code took too much time or memory')));
    deno.stdin.on('error', () => {}); // it has ended: `close` says so
    const send = (message: object) => deno.stdin.write(`${JSON.stringify(message)}\n`);

    let received = 0;
    deno.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_BYTES) deno.kill('SIGKILL');
    });
    // The code can write lines of its own: expect anything.
    const read = (line: string) => {
      const { id, tool, input, result, error } = JSON.parse(line);
      if (typeof tool !== 'string') {
        return error === undefined ? resolve(result) : reject(new Error(String(error)));
      }
      call(tool, input).then(
        (output) => send({ id, output }),
        (cause: Error) => send({ id, error: cause.message }),
      );
    };
    createInterface({ input: deno.stdout }).on('line', (line) => {
      try {
        read(line);
      } catch {
        reject(new Error('The code broke its sandbox'));
      }
    });
    send({ code });
  });
// #endregion host
