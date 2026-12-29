/**
 * @internal Whether two values are the same JSON, whatever the order of the keys in their objects: a
 * database may change that. A key with `undefined` is not there.
 */
export function isSameJson(one: unknown, other: unknown): boolean {
  if (one === other) return true;
  if (!isObject(one) || !isObject(other) || Array.isArray(one) !== Array.isArray(other)) {
    return false;
  }
  const keys = keysOf(one);
  return (
    keys.length === keysOf(other).length && keys.every((key) => isSameJson(one[key], other[key]))
  );
}

const keysOf = (it: Readonly<Record<string, unknown>>): string[] =>
  Object.keys(it).filter((key) => it[key] !== undefined);

/** @internal A text that two JSON values have in common when they are the same, and only then. */
export const jsonKey = (value: unknown): string =>
  JSON.stringify(value, (_, it: unknown) =>
    isObject(it) && !Array.isArray(it)
      ? Object.fromEntries(Object.entries(it).sort(([one], [other]) => (one < other ? -1 : 1)))
      : it,
  ) ?? '';

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;
