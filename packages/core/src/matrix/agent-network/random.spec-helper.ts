/** Numbers in [0, 1), the same ones for the same seed (mulberry32). */
export function randomFrom(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (probability: number) => next() < probability,
    upTo: (max: number) => Math.floor(next() * (max + 1)),
    oneOf: <T>(values: readonly [T, ...T[]]): T => values[Math.floor(next() * values.length)] as T,
  };
}
export type Random = ReturnType<typeof randomFrom>;
