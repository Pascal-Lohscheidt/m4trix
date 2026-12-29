import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const core = (path: string) => at(`../../../packages/core/${path}`);

/** Runs the tests that the docs show: `pnpm --filter website docs:test`. See `paths` in tsconfig.json. */
export default defineConfig({
  root: at('.'),
  resolve: {
    alias: [
      { find: /^@m4trix\/core$/, replacement: core('src/index.ts') },
      { find: /^@m4trix\/core\/testing$/, replacement: core('src/testing/index.ts') },
      { find: /^@ai-sdk\/(anthropic|openai)$/, replacement: at('ai-sdk-providers.ts') },
      { find: /^ai$/, replacement: core('node_modules/ai') },
    ],
  },
  test: {
    include: ['**/*-test.mts'],
    exclude: ['guides/testing/contracts-test.mts'], // it needs adapters that do not exist
  },
});
