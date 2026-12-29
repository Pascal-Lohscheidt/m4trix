/**
 * Whether `value` is one of ours, with one of `tags`. Its `_tag` says so, not its class: an app may
 * have two copies of this package, one loaded as ESM and one as CommonJS, and each has classes of
 * its own.
 */
export const isTagged = <T extends { readonly _tag: string }>(
  value: unknown,
  ...tags: ReadonlyArray<T['_tag']>
): value is T => {
  const tag = (value as { readonly _tag?: unknown } | null | undefined)?._tag;
  return tags.some((one) => one === tag);
};
