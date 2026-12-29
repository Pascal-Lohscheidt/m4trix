import { describe, expect, it } from 'vitest';
import { isSameJson, jsonKey } from './same-json.js';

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
    // As JSON has it.
    [{ a: 1, b: undefined }, { a: 1 }],
    [{ a: 1 }, { b: undefined, a: 1 }],
    [{ a: undefined }, { b: undefined }],
  ])('takes %j and %j for the same', (one, other) => {
    expect(isSameJson(one, other)).toBe(true);
    expect(jsonKey(one)).toBe(jsonKey(other));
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
    [{ a: null }, { a: undefined }],
    [
      { a: 1, b: undefined },
      { a: 1, b: 2 },
    ],
    [{ toString: 1 }, { other: 1 }],
  ])('does not take %j and %j for the same', (one, other) => {
    expect(isSameJson(one, other)).toBe(false);
    expect(jsonKey(one)).not.toBe(jsonKey(other));
  });
});
