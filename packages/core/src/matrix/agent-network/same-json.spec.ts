import { describe, expect, it } from 'vitest';
import { isSameJson } from './same-json.js';

describe('isSameJson', () => {
  it.each([
    [1, 1],
    ['a', 'a'],
    [null, null],
    [[], []],
    [{}, {}],
    [
      { a: 1, b: [{ c: null, d: 'x' }] },
      { b: [{ d: 'x', c: null }], a: 1 },
    ],
  ])('takes %j and %j for the same', (one, other) => {
    expect(isSameJson(one, other)).toBe(true);
  });

  it.each([
    [1, 2],
    [1, '1'],
    [null, {}],
    [{}, null],
    [[], {}],
    [{}, []],
    [
      [1, 2],
      [2, 1],
    ],
    [[1], [1, 2]],
    [{ a: 1 }, { a: 1, b: 2 }],
    [{ a: 1, b: 2 }, { a: 1 }],
    [{ a: null }, { b: null }],
    [{ toString: 1 }, { other: 1 }],
  ])('does not take %j and %j for the same', (one, other) => {
    expect(isSameJson(one, other)).toBe(false);
  });
});
