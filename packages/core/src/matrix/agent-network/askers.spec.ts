import { expect, test, vi } from 'vitest';
import { createAskers } from './askers.js';

test('a failure is logged at once when nobody may ask any more', () => {
  const log = vi.fn();
  createAskers().failed(log);
  expect(log).toHaveBeenCalledOnce();
});

test('it is not logged when somebody has asked', () => {
  const log = vi.fn();
  const askers = createAskers();
  const letGo = askers.hold();
  askers.asked();
  askers.failed(log);
  letGo();
  expect(log).not.toHaveBeenCalled();
});

test('it waits for all who may still ask, and is logged once', () => {
  const log = vi.fn();
  const askers = createAskers();
  const before = askers.hold();
  before();
  const letGo = [askers.hold(), askers.hold()];
  // Letting go twice says no more than once.
  letGo[0]?.();
  letGo[0]?.();
  askers.failed(log);
  expect(log).not.toHaveBeenCalled();
  letGo[1]?.();
  expect(log).toHaveBeenCalledOnce();

  // Who comes later is told, but changes nothing.
  askers.hold()();
  askers.asked();
  askers.hold()();
  expect(log).toHaveBeenCalledOnce();
});

test('it is not logged when who may still ask does so', () => {
  const log = vi.fn();
  const askers = createAskers();
  const letGo = askers.hold();
  askers.failed(log);
  askers.asked();
  letGo();
  expect(log).not.toHaveBeenCalled();
});
