import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';
import { sidecarConfig } from './tsup.sidecar.config.js';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')) as {
  version: string;
};

export default defineConfig([
  {
    entry: { index: 'src/index.ts', aws: 'src/aws.ts', otel: 'src/otel.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    splitting: false,
    sourcemap: true,
    clean: true,
    treeshake: true,
    minify: false,
    target: ['node20', 'es2020'],
    platform: 'node',
    define: {
      __M4TRIX_TRACING_VERSION__: JSON.stringify(pkg.version),
    },
    external: [
      '@aws-sdk/client-dynamodb',
      '@aws-sdk/client-s3',
      '@aws-sdk/lib-dynamodb',
      '@m4trix/core',
    ],
  },
  sidecarConfig,
]);
