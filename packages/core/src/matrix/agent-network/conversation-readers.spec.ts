import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createConversationReaders } from './conversation-readers.js';

const chat = { contextId: 'c', principalId: 'alice' };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test('a conversation is unread from when its last reader left', () => {
  const readers = createConversationReaders();
  const [leave, leaveToo] = [readers.open(chat), readers.open(chat)];
  const watch = readers.watch(chat);
  vi.advanceTimersByTime(1_000);
  leave();
  vi.advanceTimersByTime(1_000);
  expect(watch.isUnreadFor(0)).toBe(false);
  leaveToo();
  vi.advanceTimersByTime(98);
  expect(watch.isUnreadFor(100)).toBe(false);
  vi.advanceTimersByTime(1);
  expect(watch.isUnreadFor(100)).toBe(true);
  // Somebody comes back.
  const leaveAgain = readers.open(chat);
  expect(watch.isUnreadFor(100)).toBe(false);
  leaveAgain();
  vi.advanceTimersByTime(98);
  expect(watch.isUnreadFor(100)).toBe(false);
});

test('who begins to watch has just been there, for all that watch', () => {
  const readers = createConversationReaders();
  const watch = readers.watch(chat);
  vi.advanceTimersByTime(98);
  expect(watch.isUnreadFor(100)).toBe(false);
  const other = readers.watch(chat);
  vi.advanceTimersByTime(98);
  expect([watch, other].map((it) => it.isUnreadFor(100))).toEqual([false, false]);
  vi.advanceTimersByTime(1);
  expect([watch, other].map((it) => it.isUnreadFor(100))).toEqual([true, true]);
});

test('that of somebody else, or another one, does not count', () => {
  const readers = createConversationReaders();
  const watch = readers.watch(chat);
  readers.open({ contextId: 'c' });
  readers.open({ contextId: 'c', principalId: 'eve' });
  readers.open({ contextId: 'd', principalId: 'alice' });
  vi.advanceTimersByTime(100);
  expect(watch.isUnreadFor(100)).toBe(true);
});

test('nothing is left of a conversation that nobody reads or watches', () => {
  const readers = createConversationReaders();
  const watch = readers.watch(chat);
  const leave = readers.open(chat);
  watch.stop();
  watch.stop();
  expect(readers.size()).toBe(1);
  leave();
  leave();
  expect(readers.size()).toBe(0);
});
