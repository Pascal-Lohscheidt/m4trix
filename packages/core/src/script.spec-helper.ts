import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const SRC = dirname(fileURLToPath(import.meta.url));

/** A script in a Node process of its own. */
export type Script = {
  readonly child: ChildProcess;
  /** What it has written so far, errors included. */
  readonly output: () => string;
  /** The exit code, once the process has ended by itself; `null` when it was killed. */
  readonly exited: Promise<number | null>;
};

const running = new Set<ChildProcess>();

/** For `afterEach`: ends the scripts that still run. */
export function killScripts(): void {
  for (const child of running) child.kill('SIGKILL');
  running.clear();
}

/**
 * Bundles `script`, a TypeScript module of its own next to `src/index.ts` (`./index.js` is this
 * package, and so is `@m4trix/core`), and runs it.
 */
export async function startScript(script: string): Promise<Script> {
  const bundle = await build({
    stdin: { contents: script, loader: 'ts', resolveDir: SRC },
    alias: { '@m4trix/core': join(SRC, 'index.ts') },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  const child = spawn(process.execPath, ['--input-type=module', '-']);
  running.add(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output += chunk;
    });
  }
  child.stdin.end(bundle.outputFiles[0]?.text);
  const exited = once(child, 'exit').then(([code]) => {
    running.delete(child);
    return code as number | null;
  });
  return { child, output: () => output, exited };
}
