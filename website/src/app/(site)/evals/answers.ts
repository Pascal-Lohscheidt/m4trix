import answers from './answers.json';

/** A question of the recorded run. A script plays the model, the scores are from `m4trix-eval`. */
export interface Question {
  question: string;
  /** A good answer contains all of these. */
  mustSay: string[];
  /** The different answers it got. */
  texts: string[];
  /** Which of them came first, second, …, 20th. */
  before: number[];
  /** The same with "Answer in one sentence." in the prompt. */
  after: number[];
}

export const QUESTIONS: Question[] = answers;
export const REPETITIONS = Array.from({ length: 20 }, (_, i) => i);

/** The number of the text that came as answer `i`. */
export const textNumber = (item: Question, i: number, changed = false) =>
  (changed ? item.after : item.before)[i] ?? 0;
export const answerTo = (item: Question, i: number, changed = false) =>
  item.texts[textNumber(item, i, changed)] ?? '';
export const passes = (item: Question, text: string) =>
  item.mustSay.every((words) => text.includes(words));
