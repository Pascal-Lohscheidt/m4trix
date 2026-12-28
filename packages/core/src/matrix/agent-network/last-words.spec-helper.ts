import type { Random } from './random.spec-helper.js';

/** What an agent still has to say once its run is cancelled, and when. */
export const FINISHES = ['silent', 'at once', 'late', 'never ends', 'after the limit'] as const;
export type Finish = (typeof FINISHES)[number];

export const drawFinish = (random: Random): Finish =>
  random.oneOf(['silent', 'at once', 'at once', 'late', 'late', 'never ends', 'after the limit']);

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

/**
 * Says something in the way of `finish`, which is what an agent does with the rest of its time. Tells
 * for each one whether it is in time. Nobody waits longer than five seconds.
 */
async function finishWith(
  finish: Finish,
  say: (text: string, isInTime: boolean) => void,
): Promise<void> {
  if (finish === 'silent') return;
  if (finish === 'after the limit') {
    await sleep(5_100);
    say('too late', false);
    return;
  }
  if (finish === 'late') await sleep(15);
  say('one', true);
  await sleep(2);
  say('two', true);
  if (finish === 'never ends') await new Promise(() => {});
}

/**
 * To be called by logic that begins: it has such last words once `signal` aborts, next to all else it
 * does then. It awaits what this returns before it is over.
 */
export function withLastWords(
  signal: AbortSignal,
  finish: Finish,
  say: (text: string, isInTime: boolean) => void,
): () => Promise<void> {
  let isOver = false;
  let finished = Promise.resolve();
  signal.addEventListener('abort', () => {
    // One that has returned hears of it as well, but has nothing more to say.
    if (!isOver) finished = finishWith(finish, say);
  });
  return () => {
    isOver = !signal.aborted;
    return finished;
  };
}
