/** One line of the load test: the median of three rounds in new containers with one CPU. */
interface Row {
  users: number;
  /** Finished runs in each second. */
  perSecond: number;
  /** Median time until the answer, in ms. */
  answer: number;
  /** MB at the peak. */
  memory: number;
}

const rows = (...list: [users: number, perSecond: number, answer: number, memory: number][]) =>
  list.map(([users, perSecond, answer, memory]): Row => ({ users, perSecond, answer, memory }));

/** Three pairs of agents in parallel. */
const PAIRS = {
  m4trix: rows([100, 66, 1530, 133], [500, 274, 1843, 231], [1000, 280.3, 3360, 296]),
  flat: rows([100, 46.9, 2309, 108], [500, 228.8, 2343, 152], [1000, 381.9, 2546, 199]),
  subgraphs: rows([100, 66.1, 1514, 134], [500, 195.9, 2553, 248], [1000, 185.7, 5248, 398]),
};

/** One agent, every step saved in Postgres. */
const SAVED = {
  m4trix: rows(
    [50, 37.7, 1321, 117],
    [200, 118.4, 1551, 150],
    [400, 98.4, 3139, 175],
    [800, 112.9, 5806, 236],
  ),
  langGraph: rows(
    [50, 36.7, 1343, 103],
    [200, 149.4, 1328, 120],
    [400, 203, 2016, 140],
    [800, 187, 4398, 174],
  ),
  /** LangGraph with its default durability, which saves in the background. */
  langGraphDefault: rows(
    [50, 37.9, 1314, 105],
    [200, 151.1, 1311, 121],
    [400, 219.6, 1813, 141],
    [800, 139.9, 5686, 196],
  ),
};

/** One agent, nothing saved. */
const MEMORY = {
  m4trix: rows(
    [100, 75.5, 1323, 141],
    [500, 282.3, 1803, 207],
    [1000, 338.4, 3121, 260],
    [2000, 309.8, 6299, 388],
  ),
  langGraph: rows(
    [100, 75.7, 1315, 110],
    [500, 351.7, 1411, 148],
    [1000, 373.6, 2741, 188],
    [2000, 487.2, 5367, 292],
  ),
};

const best = (list: Row[]) => Math.round(Math.max(...list.map((row) => row.perSecond)));
const answerAt = (list: Row[], users: number) =>
  `${((list.find((row) => row.users === users)?.answer ?? 0) / 1000).toFixed(1)} s`;

const WORK = 'Each run is three model calls of 0.4 seconds and two tools of 0.05 seconds.';
const NOTHING_SAVED =
  'Nothing is written to disk: LangGraph runs without a checkpointer, and m4trix keeps the runs in memory.';

export interface LoadCase {
  name: string;
  m4trix: Row[];
  langGraph: Row[];
  subgraphs?: Row[];
  result: string;
  why: string;
  how: string;
}

export const CASES: LoadCase[] = [
  {
    name: 'Three pairs in parallel',
    m4trix: PAIRS.m4trix,
    langGraph: PAIRS.flat,
    subgraphs: PAIRS.subgraphs,
    result: `At 500 users m4trix answers in ${answerAt(PAIRS.m4trix, 500)}, LangGraph in ${answerAt(PAIRS.flat, 500)}. At 1,000 users LangGraph is ahead.`,
    why: `Three pairs of agents work on one question, and the pairs are not equally fast. In m4trix an agent begins when its event is there. A flat LangGraph graph moves in steps, and each step waits for its slowest agent. With a subgraph for each pair nothing waits: ${answerAt(PAIRS.subgraphs, 100)} at 100 users. But that needs more CPU, and at 500 users it takes ${answerAt(PAIRS.subgraphs, 500)}.`,
    how: `The pairs take 1.2 + 0.3, 0.2 + 1.1 and 0.4 + 0.5 seconds. ${NOTHING_SAVED}`,
  },
  {
    name: 'One agent, saved in Postgres',
    m4trix: SAVED.m4trix,
    langGraph: SAVED.langGraph,
    result: `With Postgres, LangGraph finishes about ${best(SAVED.langGraph)} runs a second and m4trix about ${best(SAVED.m4trix)}.`,
    why: `One agent with two tools, and every step is saved before the next one begins. In LangGraph that is durability "sync". With its default, which saves in the background, LangGraph finishes ${best(SAVED.langGraphDefault)}. m4trix sends more statements for each run, 17 instead of 14. It also keeps track of which server has which run, so that another one can take over.`,
    how: `${WORK} Postgres 17 has two CPUs and 1 GB of its own.`,
  },
  {
    name: 'One agent, no database',
    m4trix: MEMORY.m4trix,
    langGraph: MEMORY.langGraph,
    result: `Without a store, LangGraph finishes up to ${best(MEMORY.langGraph)} runs a second and m4trix up to ${best(MEMORY.m4trix)}.`,
    why: 'One agent with two tools. Up to 100 users both are as fast as the model. From 500 users on the CPU is busy, and LangGraph needs less of it for each run.',
    how: `${WORK} ${NOTHING_SAVED}`,
  },
];

/** Said under every case. */
export const SETUP =
  'A script plays the model. Every user sends the next question when the answer is there. No run failed. Median of 3 rounds in new containers, on a laptop. Single rounds were up to half away from these numbers. m4trix from the main branch in December 2026, LangGraph.js 1.8.2. Real models are slower, so the CPU matters less.';
