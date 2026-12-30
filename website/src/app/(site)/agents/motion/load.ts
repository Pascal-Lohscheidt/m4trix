import { drawChart, type Series } from '@/lib/site/chart';
import type { Kit } from '@/lib/site/kit';
import { CASES, type LoadCase, SETUP } from '../load-test';

const VALUES = [
  { chart: '.c1', unit: ' s', key: 'answer', scale: 1000 },
  { chart: '.c2', unit: '', key: 'perSecond', scale: 1 },
  { chart: '.c3', unit: ' MB', key: 'memory', scale: 1 },
] as const;

/** At most five steps from 0 to a round number above `max`. */
function niceTicks(max: number): number[] {
  const step = [0.5, 1, 2, 3, 5, 10, 20, 50, 100, 200].find((size) => max / size <= 5) ?? 200;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => Number((i * step).toFixed(1)));
}

/** On one server, it depends: three cases, each with time, runs and memory. */
export function startLoad(kit: Kit) {
  const seriesOf = (test: LoadCase, { key, scale }: (typeof VALUES)[number]): Series[] => {
    const line = (name: string, color: string, rows = test.m4trix): Series => ({
      name,
      color,
      points: rows.map((row) => [row.users, row[key] / scale]),
    });
    const m4trix = line('m4trix', '#2a9fd6');
    if (!test.subgraphs) return [line('LangGraph', '#d9772f', test.langGraph), m4trix];
    return [
      line('LangGraph, flat graph', '#d9772f', test.langGraph),
      line('LangGraph, subgraphs', '#8d5b3a', test.subgraphs),
      m4trix,
    ];
  };

  kit.choose(kit.$$('.ld .seg button'), (index) => {
    const test = CASES[index];
    if (!test) return;
    const users = test.m4trix.map((row) => row.users);
    const most = users.at(-1) ?? 1;
    for (const value of VALUES) {
      const series = seriesOf(test, value);
      const yTicks = niceTicks(
        Math.max(...series.flatMap(({ points }) => points.map((p) => p[1]))),
      );
      drawChart(kit, kit.$(value.chart), {
        series,
        x: [0, most],
        yMax: yTicks.at(-1) ?? 1,
        xTicks: [0, ...users.filter((x) => x / most > 0.15)],
        yTicks,
        formatX: (x) => x.toLocaleString('en'),
        unit: value.unit,
        xName: 'users',
        xTitle: 'Users at the same time',
        legend: true,
        height: 270,
      });
    }
    kit.$('.result').textContent = test.result;
    kit.$('.why').textContent = test.why;
    kit.$('.setup').textContent = `${test.how} ${SETUP}`;
  });
}
