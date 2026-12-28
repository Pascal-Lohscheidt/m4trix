/** The longest a timer can wait, more than three weeks. It is over at once when told to wait longer. */
export const LONGEST_TIMER = 2 ** 31 - 1;

/**
 * What a store answers to `call`, or an error once `millis` are over. What it answers later no
 * longer counts, though what it was asked for may still have been done.
 */
export function answerInTime<T>(call: string, answer: Promise<T>, millis: number): Promise<T> {
  if (millis > LONGEST_TIMER) return answer;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`The trace store did not answer "${call}" within ${millis}ms`));
    }, millis);
    Promise.resolve(answer)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}
