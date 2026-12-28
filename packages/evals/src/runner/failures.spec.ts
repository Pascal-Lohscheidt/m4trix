import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { createRunner } from './api.js';
import { PROGRAMMATIC_RUN_CONFIG, type RunnerApi, type RunnerEvent } from './index.js';

const roots: string[] = [];
const runners: RunnerApi[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const runner of runners.splice(0)) await runner.shutdown();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** The parts of the user's files that a spec is about, as source code. */
interface Fixture {
  /** Of the evaluator. The default lets every test case pass. */
  evaluate?: string;
  resolveContext?: string;
  passCriterion?: string;
  /** Of the test case `second`. */
  output?: string;
}

/** A runner for the test cases `first` and `second` in one dataset, with one evaluator. */
async function createFixtureRunner(fixture: Fixture = {}): Promise<RunnerApi> {
  /** Under package root (Vitest cwd); avoid system temp: sandboxed runs cannot read /tmp. */
  const root = await mkdtemp(join(process.cwd(), '.tmp-runner-'));
  roots.push(root);
  const testCase = (name: string, output: string) =>
    `export const ${name} = {
      getName: () => '${name}',
      getTags: () => [],
      getInput: () => '${name}',
      getOutput: ${output},
    };`;
  const files = {
    'all.dataset.mjs': `export const all = {
      getName: () => 'all',
      getDisplayLabel: () => 'all',
      getIncludedTags: () => [],
      getExcludedTags: () => [],
      getIncludedPaths: () => [],
      getExcludedPaths: () => [],
      matchesTestCase: () => true,
    };`,
    'cases.test-case.mjs': [
      testCase('first', '() => undefined'),
      testCase('second', fixture.output ?? '() => undefined'),
    ].join('\n'),
    'it.evaluator.mjs': `export const it = {
      getName: () => 'it',
      getInputSchema: () => undefined,
      getOutputSchema: () => undefined,
      getScoreSchema: () => undefined,
      getMiddlewares: () => [],
      getPassThreshold: () => undefined,
      getPassCriterion: () => ${fixture.passCriterion ?? 'undefined'},
      getEvaluateFn: () => ${fixture.evaluate ?? 'async () => ({ scores: [] })'},
      resolveContext: ${fixture.resolveContext ?? 'async () => ({})'},
    };`,
  };
  for (const [name, source] of Object.entries(files)) await writeFile(join(root, name), source);

  const runner = createRunner({
    discovery: {
      rootDir: root,
      datasetSuffixes: ['.dataset.mjs'],
      evaluatorSuffixes: ['.evaluator.mjs'],
      testCaseSuffixes: ['.test-case.mjs'],
      excludeDirectories: [],
    },
    artifactDirectory: join(root, 'results'),
  });
  runners.push(runner);
  return runner;
}

/** Runs both test cases, and waits until the run is over. */
async function runToItsEnd(runner: RunnerApi, onEvent?: (event: RunnerEvent) => void) {
  const [dataset] = await runner.collectDatasets();
  const [evaluator] = await runner.collectEvaluators();
  const cases: Record<string, { passed: boolean; error?: string }> = {};
  const ended = new Promise<Extract<RunnerEvent, { type: 'RunCompleted' | 'RunFailed' }>>(
    (resolve) => {
      runner.subscribeRunEvents((event) => {
        if (event.type === 'TestCaseProgress') {
          cases[event.testCaseName] = { passed: event.passed, error: event.errorMessage };
        }
        if (event.type === 'RunCompleted' || event.type === 'RunFailed') resolve(event);
        onEvent?.(event);
      });
    },
  );
  const { runId, artifactPath } = await runner.runDatasetWith({
    datasetId: dataset.id,
    evaluatorIds: [evaluator.id],
    ...PROGRAMMATIC_RUN_CONFIG,
  });
  return { end: await ended, cases, artifactPath, snapshot: runner.getRunSnapshot(runId) };
}

async function readArtifact(path: string): Promise<Array<Record<string, unknown>>> {
  const lines = (await readFile(path, 'utf8')).trim().split('\n');
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

const onSecond = (statement: string) =>
  `async ({ input }) => { if (input === 'second') { ${statement} } return { scores: [] }; }`;

describe('something goes wrong in a run', () => {
  test.each<{ what: string; fixture: Fixture; message: string }>([
    {
      what: 'an evaluator that rejects',
      fixture: { evaluate: onSecond("throw new Error('model is down')") },
      message: 'model is down',
    },
    {
      what: 'an evaluator that throws before it returns a promise',
      fixture: {
        evaluate: `({ input }) => { if (input === 'second') throw new Error('no key'); return { scores: [] }; }`,
      },
      message: 'no key',
    },
    {
      what: 'an evaluator that throws something else than an error',
      fixture: { evaluate: onSecond('throw { status: 429 }') },
      message: '429',
    },
    {
      what: 'a pass criterion that throws',
      fixture: {
        evaluate: 'async ({ input }) => ({ scores: [], input })',
        passCriterion: `(result) => { if (result.input === 'second') throw new Error('no such score'); return true; }`,
      },
      message: 'no such score',
    },
    {
      what: 'an expected output that throws',
      fixture: { output: "() => { throw new Error('no such file'); }" },
      message: 'no such file',
    },
  ])('$what fails its test case, and the others go on', async ({ fixture, message }) => {
    const { end, cases } = await runToItsEnd(await createFixtureRunner(fixture));

    expect(cases).toEqual({
      first: { passed: true, error: undefined },
      second: { passed: false, error: expect.stringContaining(message) },
    });
    expect(end).toMatchObject({ type: 'RunCompleted', passedTestCases: 1, failedTestCases: 1 });
  });

  test('a context that cannot be made fails the test cases that need it', async () => {
    const runner = await createFixtureRunner({
      resolveContext: "async () => { throw new Error('no database'); }",
    });

    const { end, cases } = await runToItsEnd(runner);

    expect(cases.first).toEqual({ passed: false, error: 'no database' });
    expect(end).toMatchObject({ type: 'RunCompleted', passedTestCases: 0, failedTestCases: 2 });
  });

  test('what nobody expected ends the run as failed', async () => {
    const runner = await createFixtureRunner();

    const { end, artifactPath, snapshot } = await runToItsEnd(runner, (event) => {
      if (event.type === 'TestCaseProgress') throw new Error('cannot print this score');
    });
    await runner.shutdown();

    expect(end).toMatchObject({ type: 'RunFailed', errorMessage: 'cannot print this score' });
    expect(snapshot).toMatchObject({ status: 'failed', errorMessage: 'cannot print this score' });
    expect((await readArtifact(artifactPath)).at(-1)).toMatchObject({ type: 'RunFailed' });
  });
});

describe('the artifact of a run', () => {
  test('is whole when the runner is shut down right after the run', async () => {
    const runner = await createFixtureRunner();

    const { artifactPath } = await runToItsEnd(runner);
    await runner.shutdown();

    const types = (await readArtifact(artifactPath)).map(({ type }) => type);
    expect(types).toEqual(['RunQueued', 'TestCaseProgress', 'TestCaseProgress', 'RunCompleted']);
  });

  test('is on the disk when ArtifactFlushed says so', async () => {
    const runner = await createFixtureRunner();
    const flushed = new Promise<string>((resolve) => {
      runner.subscribeRunEvents((event) => {
        if (event.type === 'ArtifactFlushed') resolve(event.artifactPath);
      });
    });

    await runToItsEnd(runner);

    expect((await readArtifact(await flushed)).at(-1)).toMatchObject({ type: 'RunCompleted' });
  });

  test('misses only the line that cannot be written, and says so', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const runner = await createFixtureRunner({
      evaluate: `async ({ input }) => ({ scores: [{ id: 'big', data: input === 'first' ? 1n : 1 }] })`,
    });

    const { artifactPath } = await runToItsEnd(runner);
    await runner.shutdown();

    const types = (await readArtifact(artifactPath)).map(({ type }) => type);
    expect(types).toEqual(['RunQueued', 'TestCaseProgress', 'RunCompleted']);
    expect(consoleError).toHaveBeenCalledOnce();
    expect(consoleError.mock.lastCall?.[0]).toContain('BigInt');
  });

  test('a runner can be shut down twice', async () => {
    const runner = await createFixtureRunner();
    await runToItsEnd(runner);

    await runner.shutdown();
    await expect(runner.shutdown()).resolves.toBeUndefined();
  });
});
