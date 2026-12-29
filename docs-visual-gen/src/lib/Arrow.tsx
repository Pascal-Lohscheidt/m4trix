import type { Point } from './geometry';
import './arrow.css';

const HEAD = 7;

/** A line through `points` with rounded corners and a head at its end. Points share an axis in pairs. */
export function Arrow({
  points,
  tone,
  radius = 14,
}: {
  points: Point[];
  /** `strong` for the path the reader should follow, `rose` for what goes wrong. */
  tone?: 'strong' | 'rose';
  radius?: number;
}) {
  const end = points[points.length - 1];
  const before = points[points.length - 2];
  const dx = Math.sign(end.x - before.x);
  const dy = Math.sign(end.y - before.y);
  const head = [
    `M ${end.x - dx * HEAD - dy * HEAD * 0.72} ${end.y - dy * HEAD - dx * HEAD * 0.72}`,
    `L ${end.x} ${end.y}`,
    `L ${end.x - dx * HEAD + dy * HEAD * 0.72} ${end.y - dy * HEAD + dx * HEAD * 0.72}`,
  ].join(' ');
  return (
    <svg className="dv-arrow" data-tone={tone} aria-hidden="true">
      <path className="dv-arrow-line" d={roundedPath(points, radius)} />
      <path className="dv-arrow-head" d={head} />
    </svg>
  );
}

function roundedPath(points: Point[], radius: number): string {
  const [first, ...rest] = points;
  let d = `M ${first.x} ${first.y}`;
  rest.forEach((point, i) => {
    const previous = points[i];
    const next = rest[i + 1];
    if (!next) {
      d += ` L ${point.x} ${point.y}`;
      return;
    }
    const a = towards(point, previous, radius);
    const b = towards(point, next, radius);
    d += ` L ${a.x} ${a.y} Q ${point.x} ${point.y} ${b.x} ${b.y}`;
  });
  return d;
}

/** The point at `distance` from `from` on the way to `to`, at most half way. */
function towards(from: Point, to: Point, distance: number): Point {
  const length = Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
  const step = Math.min(distance, length / 2);
  return {
    x: from.x + Math.sign(to.x - from.x) * step,
    y: from.y + Math.sign(to.y - from.y) * step,
  };
}
