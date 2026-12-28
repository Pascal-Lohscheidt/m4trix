import { createInterface, type Interface } from 'node:readline/promises';

type AskOptions = {
  /** Takes the question back. */
  signal?: AbortSignal;
  /** What was typed before the question was there does not answer it. */
  isDecision?: boolean;
};

export type Prompt = {
  /** What the user answers; `undefined` when `signal` aborts or the input has ended. */
  ask(question: string, options?: AskOptions): Promise<string | undefined>;
  close(): void;
};

/**
 * Asks questions on a terminal, or reads the answers from a script (`printf 'Fix it\ny\n' | …`).
 * Lines that come while nobody asks are kept for the next question.
 */
export function openPrompt(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  onInterrupt: () => void,
): Prompt {
  const early: string[] = [];
  let rl: Interface | undefined;
  let hasEnded = false;
  let end = () => {};
  const ended = new Promise<undefined>((resolve) => {
    end = () => {
      hasEnded = true;
      resolve(undefined);
    };
  });

  return {
    async ask(question, { signal, isDecision = false } = {}) {
      // Not before there is something to ask: from here on it reads the input.
      rl ??= createInterface({ input, output })
        .on('line', (line) => early.push(line))
        .on('SIGINT', onInterrupt)
        .on('close', end);
      let answer = isDecision && rl.terminal ? undefined : early.shift();
      if (answer !== undefined) {
        output.write(`${question}${answer}\n`);
        return answer;
      }
      if (!hasEnded) {
        const asked = rl.question(question, signal ? { signal } : {}).catch(() => undefined);
        answer = await Promise.race([asked, ended]);
      }
      // Only a terminal shows what is typed, and goes to the next line after it.
      if (answer === undefined) output.write('\n');
      else if (!rl.terminal) output.write(`${answer}\n`);
      return answer;
    },
    close: () => rl?.close(),
  };
}
