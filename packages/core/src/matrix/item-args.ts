/**
 * What a method takes that adds items: one by one, in a list, or both. The type parameter of such a
 * method stands for all its arguments (`<L extends ItemArgs<Layer>>(...layers: L)`): with one for
 * the item, TypeScript refuses two items of different types.
 */
export type ItemArgs<TItem> = ReadonlyArray<TItem | ReadonlyArray<TItem>>;

/** The items in the arguments `TArgs`, as a union. */
export type ItemsIn<TArgs extends ItemArgs<TItem>, TItem> = Extract<
  TArgs[number] extends infer TArg ? (TArg extends ReadonlyArray<infer T> ? T : TArg) : never,
  TItem
>;
