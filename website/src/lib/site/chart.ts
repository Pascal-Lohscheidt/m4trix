import { element, type Kit } from './kit';

export interface Series {
  name: string;
  color: string;
  points: [x: number, y: number][];
}

export interface ChartOptions {
  series: Series[];
  x: [from: number, to: number];
  yMax: number;
  xTicks: number[];
  yTicks: number[];
  formatX?: (value: number) => string;
  formatY?: (value: number) => string;
  unit?: string;
  height?: number;
  /** Called while the reader drags over the chart. */
  onPick?: (x: number) => void;
  /** What the x values are, after the number: "agents". */
  xName?: string;
  xTitle?: string;
  /** Names above the chart instead of at the ends of the lines. */
  legend?: boolean;
}

const LEFT = 52;
const TOP = 14;
const BOTTOM = 34;

const round = (value: number) => Math.round(value * 10) / 10;

/** The value of a line at `x`, between its points too. */
function valueAt({ points }: Series, x: number): number {
  const next = points.findIndex((point) => point[0] >= x);
  const [bx, by] = points.at(next < 0 ? -1 : next) ?? [0, 0];
  const before = next > 0 && bx !== x ? points[next - 1] : undefined;
  if (!before) return by;
  const [ax, ay] = before;
  return ay + ((x - ax) / (bx - ax)) * (by - ay);
}

/** A line chart with a pointer that reads all lines, and the numbers as a table below. */
export function drawChart(kit: Kit, el: HTMLElement, options: ChartOptions) {
  const { series, yMax, xTicks, yTicks, unit = '', height = 320, onPick } = options;
  const { formatX = String, formatY = String, xName = '', xTitle, legend = false } = options;
  const [from, to] = options.x;
  const xText = (x: number) => `${formatX(x)}${xName ? ` ${xName}` : ''}`;
  const yText = (line: Series, x: number) => `${formatY(round(valueAt(line, x)))}${unit}`;
  const swatch = (line: Series) => `<i class="swatch" style="--c:${line.color}"></i>${line.name}`;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute(
    'aria-label',
    series
      .map((line) => {
        const [x, y] = line.points.at(-1) ?? [0, 0];
        return `${line.name}: ${formatY(y)}${unit} at ${xText(x)}`;
      })
      .join('. '),
  );
  const tip = element('div', 'chart-tip');
  el.replaceChildren();
  el.classList.add('chart');
  if (legend) {
    const names = [...series].reverse().map((line) => `<span>${swatch(line)}</span>`);
    el.append(element('p', 'legend', names.join('')));
  }
  el.append(svg, tip);
  if (xTitle) el.append(element('p', 'chart-x-title', xTitle));

  let width = 0;
  let marked: number | null = null;
  const right = () => {
    if (legend) return 24;
    return width < 520 ? 14 : 92;
  };
  const X = (x: number) => LEFT + ((x - from) / (to - from)) * (width - LEFT - right());
  const Y = (y: number) => TOP + (1 - y / yMax) * (height - TOP - BOTTOM);

  const mark = (x: number | null, withTip = true) => {
    marked = x;
    const now = svg.querySelector('.now4');
    if (!now) return;
    if (x === null) {
      now.innerHTML = '';
      tip.style.opacity = '0';
      return;
    }
    now.innerHTML = [
      `<line class="cur" x1="${X(x)}" x2="${X(x)}" y1="${TOP}" y2="${height - BOTTOM}"/>`,
      ...series.map((line) => dot(X(x), Y(valueAt(line, x)), 6, line.color)),
    ].join('');
    tip.innerHTML = [
      `<b>${xText(x)}</b>`,
      ...series.map((line) => `<span>${swatch(line)} <b>${yText(line, x)}</b></span>`),
    ].join('');
    const beside = X(x) + 16;
    const left = beside + tip.offsetWidth > width ? X(x) - tip.offsetWidth - 16 : beside;
    const top = svg.getBoundingClientRect().top - el.getBoundingClientRect().top;
    tip.style.transform = `translate(${Math.max(0, left)}px, ${top}px)`;
    tip.style.opacity = withTip ? '1' : '0';
  };

  const draw = () => {
    width = el.clientWidth;
    if (!width) return;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('height', String(height));
    const end = width - right();
    const grid = yTicks.map(
      (y) =>
        `<line class="chart-grid" x1="${LEFT}" x2="${end}" y1="${Y(y)}" y2="${Y(y)}"/><text x="${LEFT - 10}" y="${Y(y) + 5}" text-anchor="end">${formatY(y)}</text>`,
    );
    const below = xTicks.map(
      (x) => `<text x="${X(x)}" y="${height - 8}" text-anchor="middle">${formatX(x)}</text>`,
    );
    const lines = series.map(({ color, points }) => {
      const way = points.map(([x, y]) => `${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join('L');
      const dots = points.length < 12 ? points.map(([x, y]) => dot(X(x), Y(y), 4.5, color)) : [];
      return `<path class="chart-line" stroke="${color}" d="M${way}"/>${dots.join('')}`;
    });
    const names =
      width < 520 || legend
        ? []
        : endLabels().map(({ name, y }) => {
            return `<text class="line-end" x="${end + 12}" y="${y + 5}">${name}</text>`;
          });
    svg.innerHTML = [...grid, ...below, ...lines, ...names, '<g class="now4"></g>'].join('');
    if (marked !== null) mark(marked, false);
  };

  /** The names at the ends of the lines, moved apart when two lines end close together. */
  const endLabels = () => {
    const labels = series
      .map(({ name, points }) => ({ name, y: Y(points.at(-1)?.[1] ?? 0) }))
      .sort((a, b) => a.y - b.y);
    labels.forEach((label, i) => {
      const above = labels[i - 1];
      if (above && label.y - above.y < 22) label.y = above.y + 22;
    });
    return labels;
  };

  kit.sized(el, draw);

  const xs = series[0]?.points.map(([x]) => x) ?? [];
  const nearest = (event: PointerEvent) => {
    const at = event.clientX - svg.getBoundingClientRect().left - X(from);
    const x = from + (at / (X(to) - X(from))) * (to - from);
    return xs.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a));
  };
  let kept: number | null = null;
  const { signal } = kit;
  svg.addEventListener(
    'pointermove',
    (event) => {
      const x = nearest(event);
      mark(x);
      if (event.buttons) onPick?.(x);
    },
    { signal },
  );
  svg.addEventListener(
    'pointerdown',
    (event) => {
      const x = nearest(event);
      mark(x);
      onPick?.(x);
    },
    { signal },
  );
  svg.addEventListener('pointerleave', () => mark(kept, false), { signal });

  const step = Math.ceil(xs.length / 11);
  const rows = xs.filter((_, i) => i % step === 0 || i === xs.length - 1);
  const cells = (x: number) => series.map((line) => `<td>${yText(line, x)}</td>`).join('');
  el.append(
    element(
      'details',
      'numbers',
      `<summary>Numbers as a table</summary><div><table>
        <thead><tr><th>${xName}</th>${series.map(({ name }) => `<th>${name}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((x) => `<tr><td>${formatX(x)}</td>${cells(x)}</tr>`).join('')}</tbody>
      </table></div>`,
    ),
  );

  return {
    /** Keeps the pointer at `x` while nobody points at the chart. */
    keep(x: number) {
      kept = x;
      mark(x, false);
    },
  };
}

const dot = (x: number, y: number, r: number, color: string) =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}" stroke="var(--panel)" stroke-width="2"/>`;
