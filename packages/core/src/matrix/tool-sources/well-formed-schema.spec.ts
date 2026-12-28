// @vitest-environment node
import { describe, expect, test } from 'vitest';
import { resolveRef, wellFormed, withPlainRoot } from './well-formed-schema.js';

describe('wellFormed', () => {
  test('keeps a correct schema as it is', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      description: 'A person',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[^\\n]+$' },
        age: { type: ['integer', 'null'], minimum: 0, exclusiveMaximum: 150, multipleOf: 1 },
        tags: { type: 'array', items: { enum: ['a', 'b'] }, uniqueItems: true, maxItems: 3 },
        pair: { type: 'array', prefixItems: [{ type: 'string' }, true], items: false },
        parent: { $ref: '#/$defs/Person', default: null, examples: [{}] },
        either: { anyOf: [{ const: 1 }, { type: 'string', format: 'date' }] },
        map: { type: 'object', patternProperties: { '^x-': { not: {} } }, propertyNames: {} },
      },
      required: ['name'],
      dependentRequired: { age: ['name'] },
      additionalProperties: false,
      'x-order': 7,
      $defs: { Person: { type: 'object', properties: { of: { $ref: '#' } } } },
    };

    expect(wellFormed(schema)).toEqual(schema);
  });

  test('leaves out what is no JSON Schema, which a provider would refuse a request for', () => {
    expect(
      wellFormed({
        type: 'object',
        $id: 'https://test.local/a.json',
        title: 7,
        properties: {
          wrongType: { type: 'banana', description: 'kept' },
          noType: { type: [] },
          twice: { type: ['string', 'string'] },
          olderRequired: { type: 'string', required: true },
          olderLimit: { type: 'number', minimum: 1, exclusiveMinimum: true },
          olderTuple: { type: 'array', items: [{ type: 'string' }, 'x'] },
          emptyTuple: { type: 'array', items: [] },
          noSchema: 'string',
          nothing: null,
          counts: { minLength: -1, maxLength: '3', maxItems: 1.5, multipleOf: 0 },
          pattern: { pattern: '(' },
          noPattern: { pattern: 3 },
          lists: { anyOf: [], allOf: 'x', enum: [], uniqueItems: 'yes' },
          elsewhere: { $ref: 'https://evil.test/schema.json' },
          nowhere: { $ref: '#/$defs/Missing' },
          malformed: { $ref: '#/%' },
          through: { $ref: '#/title/0' },
          moved: { $ref: '#/properties/olderTuple/items/0' },
          constructor: { type: 'string' },
        },
        patternProperties: 3,
        required: ['a', 'a'],
        dependentRequired: { a: 'b' },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        wrongType: { description: 'kept' },
        noType: {},
        twice: {},
        olderRequired: { type: 'string' },
        olderLimit: { type: 'number', minimum: 1 },
        olderTuple: { type: 'array', prefixItems: [{ type: 'string' }, {}] },
        emptyTuple: { type: 'array' },
        noSchema: {},
        nothing: {},
        counts: {},
        pattern: {},
        noPattern: {},
        lists: {},
        elsewhere: {},
        nowhere: {},
        malformed: {},
        through: {},
        moved: {},
        constructor: { type: 'string' },
      },
    });
    expect(wellFormed('nonsense')).toEqual({});
  });

  test('ends a schema that goes too deep', () => {
    let deep: object = { type: 'string' };
    for (let level = 0; level < 100; level++) deep = { items: deep };

    const text = JSON.stringify(wellFormed(deep));

    expect(text.match(/items/g)).toHaveLength(33);
    expect(text).not.toContain('string');
  });
});

describe('resolveRef', () => {
  test('follows a JSON pointer within the schema', () => {
    const root = { $defs: { 'a/b~c d': { type: 'string' } }, items: [{ type: 'null' }] };

    expect(resolveRef(root, '#')).toBe(root);
    expect(resolveRef(root, '#/$defs/a~1b~0c%20d')).toEqual({ type: 'string' });
    expect(resolveRef(root, '#/items/0')).toEqual({ type: 'null' });
    expect(resolveRef(root, '#/toString')).toBeUndefined();
    expect(resolveRef(root, undefined)).toBeUndefined();
  });
});

describe('withPlainRoot', () => {
  test('leaves a plain root alone', () => {
    const schema = { type: 'object', properties: { a: { anyOf: [{}] } } };

    expect(withPlainRoot(schema)).toBe(schema);
  });

  test('puts the properties of all alternatives together, once each and only optional', () => {
    expect(
      withPlainRoot({
        type: 'object',
        required: ['kind'],
        properties: { kind: { type: 'string' } },
        oneOf: [
          { properties: { kind: { const: 'a' }, a: { type: 'number' } }, required: ['a'] },
          { anyOf: [{ properties: { b: true } }, true] },
        ],
        allOf: [{ $ref: '#/$defs/Paged' }],
        $defs: { Paged: { properties: { page: { type: 'integer' } }, required: ['page'] } },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        kind: { type: 'string' },
        page: { type: 'integer' },
        a: { type: 'number' },
        b: true,
      },
      required: ['kind', 'page'],
      $defs: { Paged: { properties: { page: { type: 'integer' } }, required: ['page'] } },
    });
  });

  test('is quick with definitions that refer to each other over and over', () => {
    const $defs = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => {
        const next = { $ref: `#/$defs/D${(index + 1) % 60}` };
        return [`D${index}`, { anyOf: [next, next, next], properties: { [`p${index}`]: {} } }];
      }),
    );

    const plain = withPlainRoot({ type: 'object', $ref: '#/$defs/D0', $defs });

    expect(Object.keys(plain.properties as object)).toHaveLength(60);
  });
});
