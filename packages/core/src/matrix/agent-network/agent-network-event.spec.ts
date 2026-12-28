import { Effect, Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { InvalidEventError } from '../validation.js';
import {
  AgentNetworkEvent,
  type AgentNetworkEventDef,
  type EventMeta,
} from './agent-network-event.js';

const AddTask = AgentNetworkEvent.of(
  'add-task',
  S.Struct({ title: S.String, tags: S.Array(S.String) }),
);

/** The error `fn` throws, which has to be an `InvalidEventError`. */
function invalidEvent(fn: () => unknown): InvalidEventError {
  try {
    fn();
  } catch (error) {
    if (error instanceof InvalidEventError) return error;
    throw error;
  }
  throw new Error('expected an InvalidEventError');
}

const pathsOf = (error: InvalidEventError): string[] => error.issues.map((issue) => issue.path);

describe('AgentNetworkEvent.of', () => {
  test('creates an event definition', () => {
    const event = AgentNetworkEvent.of('test', S.String);

    expect(event.name).toBe('test');
    expect(event.payload).toBe(S.String);
    expect(event.transient).toBe(false);
    expectTypeOf(event).toEqualTypeOf<AgentNetworkEventDef<'test', S.String>>();
  });

  test('refuses a reserved name', () => {
    expect(() => AgentNetworkEvent.of('m4trix:mine', S.String)).toThrow('reserved');
  });
});

describe('make', () => {
  test('makes an event without meta, as emit takes it', () => {
    const event = AddTask.make({ title: 'Do the thing', tags: ['home'] });

    expect(event).toEqual({ name: 'add-task', payload: { title: 'Do the thing', tags: ['home'] } });
    expectTypeOf(event).toEqualTypeOf<{
      name: 'add-task';
      payload: { readonly title: string; readonly tags: ReadonlyArray<string> };
    }>();
  });

  test('its value is typed: a wrong, a missing and an unknown field are type errors', () => {
    expectTypeOf(AddTask.make)
      .parameter(0)
      .toEqualTypeOf<{ readonly title: string; readonly tags: ReadonlyArray<string> }>();

    // @ts-expect-error -- a wrong field
    expect(() => AddTask.make({ title: 1, tags: [] })).toThrow(InvalidEventError);
    // @ts-expect-error -- a missing field
    expect(() => AddTask.make({ title: 'x' })).toThrow(InvalidEventError);
    // @ts-expect-error -- an unknown field
    AddTask.make({ title: 'x', tags: [], priority: 1 });
  });

  test('throws an InvalidEventError with every issue, path and message', () => {
    const error = invalidEvent(() =>
      AddTask.make({ title: 1, tags: ['a', 2] } as unknown as { title: string; tags: string[] }),
    );

    expect(error._tag).toBe('InvalidEventError');
    expect(error.eventName).toBe('add-task');
    expect(pathsOf(error)).toEqual(['title', 'tags[1]']);
    expect(error.message).toBe(
      `Invalid "add-task" event:\n- title: ${error.issues[0]?.message}\n- tags[1]: ${error.issues[1]?.message}`,
    );
    expect(error.issues[0]?.message).toMatch(/string/i);
  });

  test('drops fields the schema does not know', () => {
    const value = { title: 'x', tags: [], password: 'secret' };

    expect(AddTask.make(value).payload).toEqual({ title: 'x', tags: [] });
  });

  test('takes the decoded value: a Date for S.Date, no ISO string', () => {
    const Due = AgentNetworkEvent.of('due', S.Struct({ at: S.Date }));
    const at = new Date(0);

    expect(Due.make({ at }).payload.at).toEqual(at);
    // @ts-expect-error -- the JSON form is for fromJson
    const error = invalidEvent(() => Due.make({ at: at.toISOString() }));
    expect(pathsOf(error)).toEqual(['at']);
  });

  test('takes the decoded value of a schema whose encoded form has the same type', () => {
    const Data = AgentNetworkEvent.of('data', S.Struct({ text: S.StringFromBase64 }));

    expect(Data.make({ text: 'aGk=' }).payload.text).toBe('aGk=');
    expect(Data.fromJson({ text: 'aGk=' }).payload.text).toBe('hi');
  });

  test('fills in constructor defaults', () => {
    const Job = AgentNetworkEvent.of(
      'job',
      S.Struct({
        id: S.String,
        attempts: S.Number.pipe(S.withConstructorDefault(Effect.succeed(1))),
      }),
    );

    expect(Job.make({ id: 'a' }).payload).toEqual({ id: 'a', attempts: 1 });
    expect(Job.make({ id: 'a', attempts: 3 }).payload).toEqual({ id: 'a', attempts: 3 });
    expectTypeOf(Job.make({ id: 'a' }).payload.attempts).toEqualTypeOf<number>();
  });

  test('makes an instance of a schema class, from its fields or an instance', () => {
    class Point extends S.Class<Point>('Point')({ x: S.Number }) {
      get double(): number {
        return this.x * 2;
      }
    }
    const Moved = AgentNetworkEvent.of('moved', Point);
    const Path = AgentNetworkEvent.of('path', S.Struct({ to: Point }));

    expect(Moved.make({ x: 2 }).payload.double).toBe(4);
    expect(Moved.make(new Point({ x: 2 })).payload.double).toBe(4);
    expect(Path.make({ to: new Point({ x: 3 }) }).payload.to.double).toBe(6);
    expect(pathsOf(invalidEvent(() => Moved.make({ x: 'a' } as unknown as { x: number })))).toEqual(
      ['x'],
    );
  });

  test('checks filters', () => {
    const Named = AgentNetworkEvent.of(
      'named',
      S.Struct({ name: S.String.check(S.isMinLength(2)) }),
    );

    expect(pathsOf(invalidEvent(() => Named.make({ name: 'a' })))).toEqual(['name']);
  });

  test('lets an error of the schema itself through', () => {
    const boom = new Error('boom');
    const Broken = AgentNetworkEvent.of(
      'broken',
      S.Struct({
        id: S.String.pipe(
          S.withConstructorDefault(
            Effect.sync(() => {
              throw boom;
            }),
          ),
        ),
      }),
    );

    expect(() => Broken.make({})).toThrow(boom);
  });
});

describe('fromJson', () => {
  const Due = AgentNetworkEvent.of('due', S.Struct({ at: S.Date, note: S.optional(S.String) }));

  test('makes an event from its JSON form', () => {
    const body: unknown = JSON.parse('{ "at": "1970-01-01T00:00:00.000Z", "extra": true }');
    const event = Due.fromJson(body);

    expect(event).toEqual({ name: 'due', payload: { at: new Date(0) } });
    expectTypeOf(event.payload.at).toEqualTypeOf<Date>();
    expectTypeOf(Due.fromJson).parameters.toEqualTypeOf<[json: unknown]>();
  });

  test('throws an InvalidEventError with every issue', () => {
    const error = invalidEvent(() => Due.fromJson({ at: 'yesterday', note: 7 }));

    expect(error.eventName).toBe('due');
    expect(pathsOf(error)).toEqual(['at', 'note']);
    expect(pathsOf(invalidEvent(() => Due.fromJson(null)))).toEqual(['']);
  });
});

describe('makeBound', () => {
  test('makes a whole envelope with the given meta', () => {
    const event = AddTask.makeBound(
      { runId: 'run-1', contextId: 'ctx-1' },
      { title: 'Do the thing', tags: [] },
    );

    expect(event).toEqual({
      name: 'add-task',
      meta: { runId: 'run-1', contextId: 'ctx-1' },
      payload: { title: 'Do the thing', tags: [] },
    });
    expectTypeOf(event.meta).toEqualTypeOf<EventMeta>();
  });

  test('fills in fresh ids for a missing runId and contextId', () => {
    const value = { title: 'x', tags: [] };
    const first = AddTask.makeBound({}, value);
    const second = AddTask.makeBound({ contextId: 'ctx-1' }, value);

    expect(first.meta.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.meta.contextId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.meta.runId).not.toBe(first.meta.runId);
    expect(second.meta.contextId).toBe('ctx-1');
    // An undefined id counts as missing.
    expect(AddTask.makeBound({ runId: undefined }, value).meta.runId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('throws an InvalidEventError for an invalid value or meta', () => {
    // @ts-expect-error -- the value is typed, like make's
    const wrongValue = invalidEvent(() => AddTask.makeBound({}, { title: 1, tags: [] }));
    expect(pathsOf(wrongValue)).toEqual(['title']);

    const wrongMeta = invalidEvent(() =>
      // @ts-expect-error -- meta is typed too
      AddTask.makeBound({ runId: 1, ts: 'now' }, { title: 'x', tags: [] }),
    );
    expect(pathsOf(wrongMeta)).toEqual(['meta.runId', 'meta.ts']);
  });
});

describe('decode', () => {
  const Due = AgentNetworkEvent.of('due', S.Struct({ at: S.Date }));
  const stored = {
    name: 'due',
    meta: { runId: 'r1', contextId: 'c1', eventId: 'e1', depth: 0 },
    payload: { at: '1970-01-01T00:00:00.000Z' },
    channels: ['main'],
  };

  test('reads a whole stored or streamed event, at once', () => {
    const event = Due.decode(JSON.parse(JSON.stringify(stored)));

    expect(event).toEqual({ name: 'due', meta: stored.meta, payload: { at: new Date(0) } });
    expectTypeOf(event).toEqualTypeOf<{
      name: 'due';
      meta: EventMeta;
      payload: { readonly at: Date };
    }>();
  });

  test('throws an InvalidEventError that says where', () => {
    expect(pathsOf(invalidEvent(() => Due.decode({ ...stored, name: 'other' })))).toEqual(['name']);
    expect(
      pathsOf(invalidEvent(() => Due.decode({ ...stored, meta: { runId: 'r1' }, payload: {} }))),
    ).toEqual(['meta.contextId', 'payload.at']);
    expect(pathsOf(invalidEvent(() => Due.decode('due')))).toEqual(['']);
  });
});

describe('is', () => {
  test('narrows an unknown value to the event', () => {
    const valid: unknown = {
      name: 'add-task',
      meta: { runId: 'r1', contextId: 'c1' },
      payload: { title: 'x', tags: [] },
    };

    expect(AddTask.is({ name: 'other', meta: {}, payload: {} })).toBe(false);
    expect(AddTask.is(valid)).toBe(true);
    if (AddTask.is(valid)) expectTypeOf(valid.payload.title).toEqualTypeOf<string>();
  });
});
