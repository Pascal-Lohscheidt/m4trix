#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseCliArgs } from './args.js';
import { openAIModel } from './model.js';
import { runProgram } from './program.js';

// The package's own .env (see .env.example); variables already set in the shell win.
const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

try {
  const args = parseCliArgs(process.argv.slice(2), process.env);
  const { OPENAI_API_KEY: apiKey, OPENAI_BASE_URL: baseUrl } = process.env;
  if (!apiKey && !baseUrl) {
    throw new Error(`OPENAI_API_KEY is not set (add it to ${envFile} or the environment).`);
  }
  process.exitCode = await runProgram({
    args,
    model: openAIModel({ model: args.model, apiKey, ...(baseUrl && { baseUrl }) }),
    input: process.stdin,
    output: process.stdout,
  });
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
