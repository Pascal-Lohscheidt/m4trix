import { letGoOfTimer } from '../duration.js';

/** `answer`, or a rejection when there is none after `ms`. `who` has to give it, for the message. */
export async function inTime<T>(answer: Promise<T>, ms: number, who: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${who} did not answer within ${ms}ms`)), ms);
    letGoOfTimer(timer);
  });
  try {
    return await Promise.race([answer, tooLate]);
  } finally {
    clearTimeout(timer);
  }
}
