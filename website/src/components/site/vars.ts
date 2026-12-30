import type { CSSProperties } from 'react';

/** Custom properties for a `style`: `vars({ '--c': 2 })`. */
export const vars = (values: Record<`--${string}`, string | number>) => values as CSSProperties;
