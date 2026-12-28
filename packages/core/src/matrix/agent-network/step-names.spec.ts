import { describe, expect, it } from 'vitest';
import { createNames } from './step-names.js';

describe('createNames', () => {
  it('gives the same names for the same values in another order', () => {
    const [one, other] = [createNames(), createNames()];
    const a = ['x', 'y', 'x'].map((value) => one('tool', { value }));
    const b = ['x', 'x', 'y'].map((value) => other('tool', { value }));
    expect(new Set(a).size).toBe(3);
    expect([b[0], b[2], b[1]]).toEqual(a);
    expect(a[0]).toMatch(/^tool:[a-z0-9]+:1$/);
  });

  it('keeps those of another base apart', () => {
    const nameOf = createNames();
    expect(nameOf('a', 1).split(':').at(-1)).toBe('1');
    expect(nameOf('b', 1).split(':').at(-1)).toBe('1');
    expect(nameOf('a', 1).split(':').at(-1)).toBe('2');
  });

  it('counts values that JSON does not know', () => {
    const nameOf = createNames();
    const names = [undefined, () => {}, 1n, 2n].map((value) => nameOf('a', value));
    expect(new Set(names).size).toBe(4);
  });
});
