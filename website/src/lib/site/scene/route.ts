export type Point = [x: number, y: number];

/** Points every 12 px along a way with corners. */
export function route(...corners: Point[]): Point[] {
  const points: Point[] = [];
  let rest = 0;
  corners.forEach((to, i) => {
    const from = corners[i - 1];
    if (!from) return;
    const [x, y] = from;
    const [u, v] = to;
    const length = Math.hypot(u - x, v - y);
    let d = rest;
    for (; d < length; d += 12) {
      points.push([x + ((u - x) * d) / length, y + ((v - y) * d) / length]);
    }
    rest = d - length;
  });
  return points;
}
