// @vitest-environment node
/**
 * `@m4trix/core` runs on Node 20+ and on Edge runtimes (Vercel Edge, Cloudflare Workers, Deno,
 * Bun): its runtime code imports nothing but `effect`, no Node built-ins. The built bundle is
 * checked the same way by `pnpm --filter @m4trix/core check:runtime` (see scripts/).
 */
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { describe, expect, test } from 'vitest';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
  engines?: Record<string, string>;
  sideEffects?: unknown;
  browser?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  exports: Record<string, unknown>;
};

const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const isBuiltin = (specifier: string): boolean =>
  specifier.startsWith('node:') || builtins.has(specifier.split('/')[0] ?? specifier);

describe('runtime support (Node 20+, Edge)', () => {
  test('the entry points bundle for a platform without Node built-ins', async () => {
    const result = await build({
      absWorkingDir: packageDir,
      entryPoints: ['src/index.ts', 'src/chat/index.ts', 'src/testing/index.ts'],
      outdir: 'out',
      bundle: true,
      write: false,
      metafile: true,
      platform: 'neutral',
      format: 'esm',
      mainFields: ['module', 'main'],
      // The only runtime dependency, a peer dependency.
      external: ['effect', 'effect/*'],
      logLevel: 'silent',
    }).catch((error: { errors?: Array<{ text: string }> }) => {
      throw new Error(
        `bundling for a neutral platform failed: ${(error.errors ?? []).map((e) => e.text).join('; ')}`,
      );
    });

    const imports = Object.values(result.metafile.outputs).flatMap((output) =>
      output.imports.map((i) => i.path),
    );
    expect(imports.filter(isBuiltin)).toEqual([]);
    // Nothing is left unbundled but effect.
    const external = [...new Set(imports.filter((path) => !path.startsWith('out/')))];
    expect(external).toContain('effect');
    expect(external.filter((path) => path !== 'effect' && !path.startsWith('effect/'))).toEqual([]);
  });

  // A page imports it: neither the runtime nor effect may come along.
  test('./chat brings nothing but what a page shows and follows a chat with, and is small', async () => {
    const { metafile, outputFiles } = await build({
      absWorkingDir: packageDir,
      entryPoints: ['src/chat/index.ts'],
      bundle: true,
      minify: true,
      write: false,
      metafile: true,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
    });

    const [output] = Object.values(metafile.outputs);
    expect(Object.keys(output?.inputs ?? {}).sort()).toEqual([
      'src/chat/index.ts',
      'src/matrix/agent-network/child-context.ts',
      'src/matrix/agent-network/same-json.ts',
      'src/matrix/base64.ts',
      'src/matrix/chat/apply-chat-event.ts',
      'src/matrix/chat/chat-error.ts',
      'src/matrix/chat/chat-files.ts',
      'src/matrix/chat/chat-request.ts',
      'src/matrix/chat/create-chat.ts',
      'src/matrix/chat/event-names.ts',
      'src/matrix/chat/follow-run.ts',
      'src/matrix/chat/page-events.ts',
      'src/matrix/chat/sending.ts',
      'src/matrix/chat/sse-parser.ts',
    ]);
    expect(output?.imports).toEqual([]);
    expect([...(output?.exports ?? [])].sort()).toEqual([
      'ChatError',
      'applyChatEvent',
      'approvalDecided',
      'createChat',
      'followRun',
      'isRunEnd',
      'userMessage',
    ]);
    // What a page loads for a chat: 28 kB, 11 kB of them on the wire. 3 kB are for following a whole
    // chat, and for messages that are sent while a run goes on, whatever gets lost: a page that does
    // not follow needs most of it, too, as soon as one of its messages waits. 2 kB are for messages
    // that wait for their turn (`isWaiting`), interrupt or steer: one that steers may be answered in
    // a run that the page did not start. 1 kB is for runs that read several messages, and for those
    // that no message began, such as reports. Less than that is for tasks in the background, which
    // can be stopped one by one. 1 kB is for what a server that is gone did not begin, and for all
    // that may come in place of an answer: a login page, or the 500 of a proxy. 0.2 kB are for a
    // decision when somebody else was first, and 0.25 kB for a run that another server goes on with.
    // As much is for a message that waits on another server than the one that the page listens to,
    // 50 bytes for a call that nobody knows the result of, and 25 for the files that a tool returned.
    // Think twice before you raise it.
    const code = outputFiles[0]?.contents ?? new Uint8Array();
    expect(code.length).toBeLessThan(28_950);
    expect(gzipSync(code).length).toBeLessThan(11_450);
  });

  test('./chat costs a page that only applies events no more than that function', async () => {
    const { outputFiles } = await build({
      absWorkingDir: packageDir,
      stdin: {
        contents: `export { applyChatEvent } from './src/chat/index.ts'`,
        resolveDir: packageDir,
      },
      bundle: true,
      minify: true,
      write: false,
      platform: 'browser',
      format: 'esm',
    });
    expect(outputFiles[0]?.text).not.toContain('Last-Event-ID');
    // 0.1 kB are for a message that waits on several servers: on each its event has another id. 50
    // bytes are for a call that nobody knows the result of.
    expect(outputFiles[0]?.contents.length).toBeLessThan(10_850);
  });
});

describe('package.json', () => {
  test('requires Node 20+', () => {
    expect(pkg.engines).toEqual({ node: '>=20' });
  });

  test('is side-effect free, without a browser field', () => {
    expect(pkg.sideEffects).toBe(false);
    expect(pkg).not.toHaveProperty('browser');
  });

  test('has effect as its only (peer) dependency', () => {
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual(['effect']);
    expect(pkg.devDependencies).toHaveProperty('effect');
  });

  test('exports the root, ./chat and ./testing with types, import, require and default, and package.json', () => {
    const entry = (dir: string) => ({
      import: { types: `./${dir}/index.d.ts`, default: `./${dir}/index.js` },
      require: { types: `./${dir}/index.d.cts`, default: `./${dir}/index.cjs` },
    });
    expect(pkg.exports).toEqual({
      '.': entry('dist'),
      './chat': entry('dist/chat'),
      './testing': entry('dist/testing'),
      './package.json': './package.json',
    });
    // It helped TypeScript with moduleResolution "node" find ./chat and ./testing. That cannot find
    // the types of effect 4, so it gave types full of `any`: an error at the import is better.
    expect(pkg).not.toHaveProperty('typesVersions');
  });
});
