import { describe, expect, test } from 'vitest';
import { beginningId, idBefore, parseSseEventId, sseEventId } from './event-position.js';

const meta = { contextId: 'a chat/1', runId: 'run%2', eventId: '~3 😀' };

describe('the SSE id of an event', () => {
  test('is read back, whatever the ids are made of', () => {
    const id = sseEventId(meta);
    expect(id).toBe('a%20chat%2F1/run%252/%7E3%20%F0%9F%98%80');
    expect(parseSseEventId(id as string)).toEqual({ ...meta, isBefore: false });
  });

  test('may be that of the place before the event', () => {
    expect(parseSseEventId(idBefore(meta))).toEqual({ ...meta, isBefore: true });
  });

  test('for the conversation alone is that of the place before its first event', () => {
    expect(sseEventId({ contextId: 'a chat/1' })).toBe(beginningId('a chat/1'));
    expect(parseSseEventId(beginningId('chat'))).toBeUndefined();
  });

  test.each([{ runId: 'run' }, { eventId: 'event' }])('is none for %o alone', (some) => {
    expect(sseEventId({ contextId: 'chat', ...some })).toBeUndefined();
  });

  test.each([
    ['nothing', ''],
    ['too few parts', 'chat/run'],
    ['too many parts', 'chat/run/event/more'],
    ['an empty part', 'chat//event'],
    ['a part that is not encoded right', 'chat/%/event'],
    ['half a surrogate pair', 'chat/%ED%A0%BD/event'],
    // A database refuses it as an error, again with every attempt.
    ['a NUL character', 'chat/run%00/event'],
  ])('%s is none', (_, id) => {
    expect(parseSseEventId(id)).toBeUndefined();
  });
});
