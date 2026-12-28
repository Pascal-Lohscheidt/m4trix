import * as Duration from 'effect/Duration';

/** The longest a timer can wait, more than three weeks. It is over at once when told to wait longer. */
export const LONGEST_TIMER = 2 ** 31 - 1;

/**
 * `duration` in milliseconds; `NaN` for what is none. That a number is missing is one of those
 * (`NaN`, `{ seconds: NaN }`): Effect takes it for no time at all.
 */
export function toMillis(duration: Duration.Input): number {
  const numbers: unknown[] =
    typeof duration === 'object' ? Object.values(duration ?? {}) : [duration];
  const parsed = Duration.fromInput(duration);
  return parsed._tag === 'None' || numbers.some(Number.isNaN)
    ? Number.NaN
    : Duration.toMillis(parsed.value);
}

/** Lets the process end before `timer`, in Node.js and Bun: elsewhere a timer is a number. */
export function letGoOfTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

const noDuration = (duration: Duration.Input, what: string): Error =>
  new Error(`${what} must be a duration such as '30 seconds', got ${String(duration)}`);

/** Throws for what is no duration; `what` says what it was given as. */
export function assertDuration(duration: Duration.Input, what: string): void {
  if (Number.isNaN(toMillis(duration))) throw noDuration(duration, what);
}

/** `duration` in milliseconds, to wait for: throws for what is none, or less than nothing. */
export function millisOf(duration: Duration.Input, what: string): number {
  const millis = toMillis(duration);
  if (millis >= 0) return millis;
  throw noDuration(duration, what);
}

/** Like `millisOf`, for what cannot be done in no time: throws for that, too. */
export function someMillisOf(duration: Duration.Input, what: string): number {
  const millis = millisOf(duration, what);
  if (millis > 0) return millis;
  throw noDuration(duration, what);
}
