/** The questions with a wrong answer in one recorded run with five repetitions. */
export const PULL_REQUEST = [
  { question: 'Where is my order 77?', scores: [100, 100, 100, 100, 0] },
  { question: 'Can I pay with two vouchers?', scores: [100, 100, 100, 100, 0] },
  { question: 'Can I return a signed copy?', scores: [100, 100, 50, 50, 50] },
  { question: 'Can I cancel my order?', scores: [100, 100, 100, 0, 0] },
  { question: 'Do you ship to Norway?', scores: [100, 100, 100, 0, 0] },
  { question: 'I typed the wrong address', scores: [100, 100, 100, 0, 0] },
];

export const average = (scores: number[]) =>
  scores.reduce((sum, score) => sum + score, 0) / scores.length;
