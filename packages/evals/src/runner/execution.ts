import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { Cause, Effect, Queue, Ref } from 'effect';
import type { Dataset } from '../evals/dataset.js';
import type { CreateDiffLogEntryOptions, EvaluatorLogEntry } from '../evals/diff.js';
import { createDiffLogEntry, createLogEntry } from '../evals/diff.js';
import type { Evaluator } from '../evals/evaluator.js';
import { getEvaluatorTagList } from '../evals/evaluator.js';
import type { MetricItem } from '../evals/metric.js';
import type { ScoreItem } from '../evals/score.js';
import { getTestCaseDisplayLabel, getTestCaseTagList } from '../evals/test-case.js';
import type { CollectedTestCase, RunnerEvent, RunSnapshot } from './events.js';
import { flushPersistence, type PersistenceQueue } from './persistence.js';
import { toNumericScoreFromScores } from './score-utils.js';

const evaluatorErrorLogEntryKey = '__m4trixEvaluatorLogEntry';

type EvaluatorCreatedError = Error & {
  [evaluatorErrorLogEntryKey]?: EvaluatorLogEntry;
};

function computeEvaluatorPassed(
  evaluator: Evaluator<unknown, unknown, unknown, unknown>,
  result: unknown,
  scores: ReadonlyArray<ScoreItem>,
): boolean {
  const scoresWithPassed = scores.filter((s) => 'passed' in s && s.passed !== undefined);
  if (scoresWithPassed.length > 0) {
    return scoresWithPassed.every((s) => s.passed === true);
  }
  const passCriterion = evaluator.getPassCriterion();
  if (passCriterion) {
    return passCriterion(result);
  }
  const passThreshold = evaluator.getPassThreshold();
  if (passThreshold !== undefined) {
    const numeric = toNumericScoreFromScores(scores);
    return numeric !== undefined && numeric >= passThreshold;
  }
  return true;
}

function normalizeResult(result: unknown): {
  scores: ReadonlyArray<ScoreItem>;
  metrics?: ReadonlyArray<MetricItem>;
} {
  if (typeof result !== 'object' || result === null) {
    return { scores: [] };
  }
  const obj = result as Record<string, unknown>;
  const scores = Array.isArray(obj.scores) ? (obj.scores as ReadonlyArray<ScoreItem>) : [];
  const metrics = Array.isArray(obj.metrics)
    ? (obj.metrics as ReadonlyArray<MetricItem>)
    : undefined;
  return { scores, metrics };
}

function readOutput(testCase: CollectedTestCase['testCase']): unknown {
  const candidate = testCase as unknown as { getOutput?: () => unknown };
  if (typeof candidate.getOutput !== 'function') {
    return undefined;
  }
  return candidate.getOutput();
}

function toError(thrown: unknown): Error {
  return thrown instanceof Error ? thrown : new Error(createLogEntry(thrown).message);
}

/** The result of `work`. What it throws comes back as an error, as if it had been returned. */
async function resultOrError(work: () => unknown): Promise<unknown> {
  try {
    return await work();
  } catch (thrown) {
    return toError(thrown);
  }
}

export interface RunTask {
  runId: string;
  triggerId: string;
  /** Same value as `meta.triggerTimestamp` for this run. */
  triggerTimestamp: number;
  datasetId: string;
  dataset: Dataset;
  evaluators: ReadonlyArray<{
    id: string;
    evaluator: Evaluator<unknown, unknown, unknown, unknown>;
  }>;
  testCases: ReadonlyArray<CollectedTestCase>;
  snapshot: RunSnapshot;
  maxConcurrency: number;
  /** When set, limits concurrent evaluation units across all runs sharing this semaphore. */
  globalEvaluationSemaphore?: ReturnType<typeof Effect.unsafeMakeSemaphore>;
  runConfigName: string;
  /** When set, forwarded as `experimentName` on evaluator `meta`. */
  experimentName?: string;
  /** Per job: tags from the run config or programmatic request; forwarded to evaluator callbacks. */
  runConfigTags: string[];
  /** Per scheduled job: how many times each dataset test case is executed. */
  repetitions: number;
}

interface EvaluationUnit {
  testCaseItem: CollectedTestCase;
  repetitionId: string;
  repetitionIndex: number;
  repetitionCount: number;
}

function buildEvaluationUnits(
  testCases: ReadonlyArray<CollectedTestCase>,
  repetitionCount: number,
): EvaluationUnit[] {
  const count = Math.max(1, repetitionCount);
  const units: EvaluationUnit[] = [];
  for (const testCaseItem of testCases) {
    const repetitionId = `rep-${randomUUID()}`;
    for (let r = 0; r < count; r++) {
      units.push({
        testCaseItem,
        repetitionId,
        repetitionIndex: r + 1,
        repetitionCount: count,
      });
    }
  }
  return units;
}

function nowIsoForFile(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function createArtifactPath(
  artifactDirectory: string,
  datasetId: string,
  runId: string,
): string {
  return join(artifactDirectory, `${datasetId}_${runId}_${nowIsoForFile()}.jsonl`);
}

function processOneEvaluation(
  task: RunTask,
  unit: EvaluationUnit,
  totalEvaluations: number,
  publishEvent: (event: RunnerEvent) => Effect.Effect<void, never, never>,
  persistenceQueue: PersistenceQueue,
  updateSnapshot: (
    runId: string,
    updater: (snapshot: RunSnapshot) => RunSnapshot,
  ) => Effect.Effect<void, never, never>,
  startedRef: Ref.Ref<number>,
  completedRef: Ref.Ref<number>,
  passedRef: Ref.Ref<number>,
  failedRef: Ref.Ref<number>,
  testCaseResultsRef: Ref.Ref<Map<string, { completedCount: number; results: boolean[] }>>,
): Effect.Effect<void, never, never> {
  const { testCaseItem, repetitionId, repetitionIndex, repetitionCount } = unit;
  return Effect.gen(function* () {
    const evaluatorRunId = `run-${randomUUID()}`;
    const started = Date.now();
    const startedEvaluations = yield* Ref.modify(startedRef, (n) => [n + 1, n + 1]);
    yield* publishEvent({
      type: 'TestCaseStarted',
      runId: task.runId,
      testCaseId: testCaseItem.id,
      testCaseName: getTestCaseDisplayLabel(testCaseItem.testCase),
      startedTestCases: startedEvaluations,
      totalTestCases: totalEvaluations,
      repetitionId,
      repetitionIndex,
      repetitionCount,
    });
    const evaluatorScores: Array<{
      evaluatorId: string;
      scores: ReadonlyArray<ScoreItem>;
      passed: boolean;
      metrics?: ReadonlyArray<MetricItem>;
      logs?: ReadonlyArray<EvaluatorLogEntry>;
    }> = [];
    let testCaseError: string | undefined;
    let evaluators = task.evaluators;
    let output: unknown;
    try {
      output = readOutput(testCaseItem.testCase);
    } catch (thrown) {
      testCaseError = toError(thrown).message;
      evaluators = [];
    }

    for (const { id: evaluatorId, evaluator } of evaluators) {
      const evaluateFn = evaluator.getEvaluateFn();
      if (!evaluateFn) {
        continue;
      }

      const logs: EvaluatorLogEntry[] = [];
      const logDiff = (expected: unknown, actual: unknown, options?: CreateDiffLogEntryOptions) => {
        logs.push(createDiffLogEntry(expected, actual, options));
      };
      const log = (message: unknown, options?: { label?: string }) => {
        logs.push(createLogEntry(message, options));
      };
      const createError = (message: unknown, options?: { label?: string }): Error => {
        const entry = createLogEntry(message, options);
        const error = message instanceof Error ? message : new Error(entry.message);
        (error as EvaluatorCreatedError)[evaluatorErrorLogEntryKey] = entry;
        return error;
      };

      try {
        const result = yield* Effect.promise(() =>
          resultOrError(async () => {
            const ctx = await evaluator.resolveContext();
            return evaluateFn({
              input: testCaseItem.testCase.getInput(),
              ctx,
              output,
              meta: {
                triggerId: task.triggerId,
                triggerTimestamp: task.triggerTimestamp,
                triggeredAt: new Date(task.triggerTimestamp).toISOString(),
                runId: evaluatorRunId,
                datasetName: task.dataset.getDisplayLabel(),
                testCaseId: testCaseItem.id,
                testCaseName: getTestCaseDisplayLabel(testCaseItem.testCase),
                repetitionId,
                repetitionIndex,
                repetitionCount,
                runConfigName: task.runConfigName,
                ...(task.experimentName !== undefined && task.experimentName !== ''
                  ? { experimentName: task.experimentName }
                  : {}),
                testCaseTags: getTestCaseTagList(testCaseItem.testCase),
                runConfigTags: task.runConfigTags,
                evaluatorTags: getEvaluatorTagList(evaluator),
              },
              logDiff,
              log,
              createError,
            });
          }),
        );
        if (result instanceof Error) throw result;
        const { scores, metrics } = normalizeResult(result);
        const passed = computeEvaluatorPassed(evaluator, result, scores);
        evaluatorScores.push({
          evaluatorId,
          scores,
          passed,
          metrics,
          logs: logs.length > 0 ? logs : undefined,
        });
      } catch (thrown) {
        const error: EvaluatorCreatedError = toError(thrown);
        logs.push(error[evaluatorErrorLogEntryKey] ?? createLogEntry(error));
        testCaseError = error.message;
        evaluatorScores.push({ evaluatorId, scores: [], passed: false, logs });
      }
    }

    const repetitionPassedThis =
      testCaseError === undefined && evaluatorScores.every((s) => s.passed);
    const completedEvaluations = yield* Ref.modify(completedRef, (n) => [n + 1, n + 1]);

    const progressEvent: RunnerEvent = {
      type: 'TestCaseProgress',
      runId: task.runId,
      testCaseId: testCaseItem.id,
      testCaseName: getTestCaseDisplayLabel(testCaseItem.testCase),
      completedTestCases: completedEvaluations,
      totalTestCases: totalEvaluations,
      repetitionId,
      repetitionIndex,
      repetitionCount,
      passed: repetitionPassedThis,
      durationMs: Date.now() - started,
      evaluatorScores,
      output,
      errorMessage: testCaseError,
    };

    yield* updateSnapshot(task.runId, (snapshot) => ({
      ...snapshot,
      completedTestCases: completedEvaluations,
    }));

    yield* publishEvent(progressEvent);
    yield* Queue.offer(persistenceQueue, {
      runId: task.runId,
      artifactPath: task.snapshot.artifactPath,
      payload: progressEvent,
    });

    const testCaseCompleted = yield* Ref.modify(
      testCaseResultsRef,
      (map): [boolean | null, Map<string, { completedCount: number; results: boolean[] }>] => {
        const key = testCaseItem.id;
        const existing = map.get(key) ?? { completedCount: 0, results: [] };
        const newResults = [...existing.results, repetitionPassedThis];
        const newCompletedCount = existing.completedCount + 1;
        const isLast = newCompletedCount === repetitionCount;
        const newMap = new Map(map);
        newMap.set(key, {
          completedCount: newCompletedCount,
          results: newResults,
        });
        const outcome: boolean | null = isLast ? newResults.every(Boolean) : null;
        return [outcome, newMap];
      },
    );

    if (testCaseCompleted !== null) {
      if (testCaseCompleted) {
        yield* Ref.update(passedRef, (n) => n + 1);
      } else {
        yield* Ref.update(failedRef, (n) => n + 1);
      }
      const [passed, failed] = yield* Effect.all([Ref.get(passedRef), Ref.get(failedRef)]);
      yield* updateSnapshot(task.runId, (snapshot) => ({
        ...snapshot,
        passedTestCases: passed,
        failedTestCases: failed,
      }));
    }
  });
}

const runTask = (
  task: RunTask,
  publishEvent: (event: RunnerEvent) => Effect.Effect<void, never, never>,
  persistenceQueue: PersistenceQueue,
  updateSnapshot: (
    runId: string,
    updater: (snapshot: RunSnapshot) => RunSnapshot,
  ) => Effect.Effect<void, never, never>,
): Effect.Effect<void, never, never> =>
  Effect.gen(function* () {
    const startedAt = Date.now();
    yield* updateSnapshot(task.runId, (snapshot) => ({
      ...snapshot,
      status: 'running',
      startedAt,
    }));
    yield* publishEvent({
      type: 'RunStarted',
      runId: task.runId,
      startedAt,
    });

    const totalEvaluations = task.testCases.length * Math.max(1, task.repetitions);
    const maxConcurrency = Math.max(1, task.maxConcurrency ?? 1);

    const completedRef = yield* Ref.make(0);
    const startedRef = yield* Ref.make(0);
    const passedRef = yield* Ref.make(0);
    const failedRef = yield* Ref.make(0);
    const testCaseResultsRef = yield* Ref.make(
      new Map<string, { completedCount: number; results: boolean[] }>(),
    );

    const evaluationUnits = buildEvaluationUnits(task.testCases, task.repetitions);

    const processEvaluation = (unit: EvaluationUnit) =>
      processOneEvaluation(
        task,
        unit,
        totalEvaluations,
        publishEvent,
        persistenceQueue,
        updateSnapshot,
        startedRef,
        completedRef,
        passedRef,
        failedRef,
        testCaseResultsRef,
      );

    const globalSem = task.globalEvaluationSemaphore;
    if (globalSem !== undefined) {
      yield* Effect.forEach(
        evaluationUnits,
        (unit) => globalSem.withPermits(1)(processEvaluation(unit)),
        { concurrency: 'unbounded', discard: true },
      );
    } else {
      yield* Effect.forEach(
        evaluationUnits,
        processEvaluation,
        maxConcurrency > 1 ? { concurrency: maxConcurrency } : undefined,
      );
    }

    const [completedEvaluations, passedUniqueTestCases, failedUniqueTestCases] = yield* Effect.all([
      Ref.get(completedRef),
      Ref.get(passedRef),
      Ref.get(failedRef),
    ]);

    const finishedAt = Date.now();
    const completedEvent: RunnerEvent = {
      type: 'RunCompleted',
      runId: task.runId,
      finishedAt,
      passedTestCases: passedUniqueTestCases,
      failedTestCases: failedUniqueTestCases,
      totalTestCases: task.testCases.length,
      artifactPath: task.snapshot.artifactPath,
    };

    yield* updateSnapshot(task.runId, (snapshot) => ({
      ...snapshot,
      status: 'completed',
      completedTestCases: completedEvaluations,
      passedTestCases: passedUniqueTestCases,
      failedTestCases: failedUniqueTestCases,
      finishedAt,
    }));

    yield* Queue.offer(persistenceQueue, {
      runId: task.runId,
      artifactPath: task.snapshot.artifactPath,
      payload: completedEvent,
    });
    yield* publishEvent(completedEvent);
    yield* flushPersistence(persistenceQueue);
    yield* publishEvent({
      type: 'ArtifactFlushed',
      runId: task.runId,
      artifactPath: task.snapshot.artifactPath,
    });
  });

/** Runs the task to its end. When something breaks that is no test case, that end is `RunFailed`. */
export const executeRunTask: typeof runTask = (
  task,
  publishEvent,
  persistenceQueue,
  updateSnapshot,
) =>
  Effect.catchAllCause(runTask(task, publishEvent, persistenceQueue, updateSnapshot), (cause) =>
    Effect.gen(function* () {
      const { runId } = task;
      const { artifactPath } = task.snapshot;
      const finishedAt = Date.now();
      const errorMessage = toError(Cause.squash(cause)).message;
      const failedEvent: RunnerEvent = {
        type: 'RunFailed',
        runId,
        finishedAt,
        errorMessage,
        artifactPath,
      };
      yield* updateSnapshot(runId, (snapshot) => ({
        ...snapshot,
        status: 'failed',
        finishedAt,
        errorMessage,
      }));
      yield* Queue.offer(persistenceQueue, { runId, artifactPath, payload: failedEvent });
      yield* publishEvent(failedEvent);
    }),
  );
