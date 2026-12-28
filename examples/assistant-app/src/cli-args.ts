import { parseArgs } from 'node:util';

export const DEFAULT_PORT = 4320;

export class CliParseError extends Error {}

export type CliArgs = { port: number; withLogs: boolean; help: boolean };

export function parseCliArgs(argv: string[]): CliArgs {
  try {
    const { values } = parseArgs({
      args: argv.slice(2),
      options: {
        port: { type: 'string', default: String(DEFAULT_PORT) },
        'with-logs': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid --port "${values.port}"`);
    }
    return { port, withLogs: values['with-logs'] ?? false, help: values.help ?? false };
  } catch (error) {
    throw new CliParseError(error instanceof Error ? error.message : String(error));
  }
}

export function cliHelpText(program: string): string {
  return `
${program} — terminal assistant powered by @m4trix/core agent network

Usage:
  ${program} [--port <n>]

Options:
  --port <n>      HTTP port for the agent server (default: ${DEFAULT_PORT})
  --with-logs     Enable server/CLI logs and Node process warnings
  -h, --help      Show this help

The CLI spawns an agent server subprocess and opens an interactive chat session.
`.trim();
}
