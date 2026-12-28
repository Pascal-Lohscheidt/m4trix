import { Hash } from 'effect';

/**
 * @internal A counter that names things by what they are: `nameOf(base, value)` gives `base`, a hash of
 * `value` and a number, so what comes with the same value gets the same name in whatever order.
 */
export function createNames(): (base: string, value: unknown) => string {
  const counts = new Map<string, number>();
  return (base, value) => {
    const name = `${base}:${hashOf(value)}`;
    const n = (counts.get(name) ?? 0) + 1;
    counts.set(name, n);
    return `${name}:${n}`;
  };
}

function hashOf(value: unknown): string {
  let text = '';
  try {
    text = JSON.stringify(value) ?? '';
  } catch {
    // Values that JSON does not know are told apart by their order alone.
  }
  return (Hash.string(text) >>> 0).toString(36);
}
