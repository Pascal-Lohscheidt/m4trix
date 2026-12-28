#!/usr/bin/env node
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliParseError, cliHelpText, parseCliArgs } from './cli-args.js';
import { runChatRepl } from './cli-chat.js';
import { createAssistantClient } from './client/trpc.js';
import { configureProcessLogging, withQuietNodeEnv } from './logging.js';

const program = 'm4trix-assistant';
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The server runs in a process of its own: from `dist`, or in dev from the sources. */
function spawnServer(port: number): ChildProcess {
  const builtServer = join(packageRoot, 'dist/server-entry.js');
  const fromSources = process.env.ASSISTANT_DEV === '1' || !existsSync(builtServer);
  const [command, script] = fromSources
    ? ['tsx', join(packageRoot, 'src/server-entry.ts')]
    : [process.execPath, builtServer];

  return spawn(command, [script, '--port', String(port)], {
    cwd: packageRoot,
    env: withQuietNodeEnv(),
    stdio: ['ignore', 'inherit', 'inherit'],
    shell: fromSources && process.platform === 'win32', // there `tsx` is a script
  });
}

async function waitForServer(port: number, timeoutMs = 10_000): Promise<void> {
  const client = createAssistantClient(port);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      await client.health.ping.query();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  throw new Error(`Server did not become ready on port ${port} within ${timeoutMs}ms`);
}

async function main(): Promise<void> {
  const { port, withLogs, help } = parseCliArgs(process.argv);
  if (help) {
    console.log(cliHelpText(program));
    return;
  }
  if (withLogs) process.env.ASSISTANT_WITH_LOGS = '1'; // the server gets it too
  configureProcessLogging();

  const server = spawnServer(port);
  server.on('error', (error) => fail(`failed to start the server: ${error.message}`));
  server.on('exit', () => fail('the server has stopped'));
  // However this process ends, the server ends with it.
  process.on('exit', () => server.kill());
  process.on('SIGINT', () => process.exit());
  process.on('SIGTERM', () => process.exit());

  await waitForServer(port);
  await runChatRepl(createAssistantClient(port));
  process.exit();
}

function fail(message: string, code = 1): never {
  process.stderr.write(`${program}: ${message}\n`);
  process.exit(code);
}

main().catch((error) => {
  fail(
    error instanceof Error ? error.message : String(error),
    error instanceof CliParseError ? 2 : 1,
  );
});
