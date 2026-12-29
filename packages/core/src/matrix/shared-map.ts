/**
 * A `WeakMap` that all copies of this package in an app have together: one loaded as ESM and one as
 * CommonJS, such as a library with tools and the app that uses them. Take it for what an agent or a
 * tool has to know of the network that runs it, which may be of the other copy.
 *
 * `name` ends with a number: count it up when the form of what is in the map changes, so that two
 * versions of this package leave each other's alone.
 */
export function sharedMap<K extends WeakKey, V>(name: `${string}/${number}`): WeakMap<K, V> {
  const key = Symbol.for(`@m4trix/core/${name}`);
  const all = globalThis as { [key: symbol]: WeakMap<K, V> | undefined };
  const known = all[key];
  if (known) return known;
  const map = new WeakMap<K, V>();
  // Not to be seen when somebody lists what is global.
  Object.defineProperty(globalThis, key, { value: map });
  return map;
}
