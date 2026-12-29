import { workersOf } from './agent-network/last-words.js';
import type { PlacedCall } from './agent-network/place.js';
import { isTagged } from './tagged.js';
import type { ToolTimeoutError } from './tool-errors.js';

/**
 * An invocation of an agent, or one attempt of a tool call, as what is begun in it sees it (`run`):
 * told to stop, or over, it waits for nothing any more.
 */
export type CallScope = {
  /** Whether it was told to stop, or is over. */
  readonly isStopped: () => boolean;
  /** Calls `listener` when that happens; the function it returns takes it back. */
  readonly onStop: (listener: () => void) => () => void;
  /** Why it was told to stop. */
  readonly reason: () => unknown;
  /** Whether it is over: it returned or failed. Told to stop, it may still go on for long. */
  readonly isOver: () => boolean;
  /** Whether who called it goes on without it: a tool whose time was up. */
  readonly isLeft: () => boolean;
  /** Says that it is over. */
  readonly end: () => void;
  /** Says that it knows of a stop from now on. The end of a cancelled run waits for it then. */
  readonly heed: () => void;
  /** For a tool call: what it does to the place of the agent it works for. */
  readonly placed: PlacedCall | undefined;
};

/**
 * The scope of one call, which is told to stop by `signal`. `invocation` is the signal of
 * the invocation that it is a part of, if that is another one.
 */
export function createCallScope(
  signal: AbortSignal,
  placed?: PlacedCall,
  invocation = signal,
): CallScope {
  // One listener on the signal, however many there are here: Node.js warns of more than ten.
  const listeners = new Set<() => void>();
  let isOver = false;
  const stop = (): void => {
    signal.removeEventListener('abort', stop);
    placed?.stopWaiting();
    for (const listener of listeners) {
      listeners.delete(listener);
      listener();
    }
  };
  const scope: CallScope = {
    isStopped: () => isOver || signal.aborted,
    onStop: (listener) => {
      if (listeners.size === 0) signal.addEventListener('abort', stop);
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) {
          signal.removeEventListener('abort', stop);
        }
      };
    },
    reason: () => signal.reason,
    isOver: () => isOver,
    isLeft: () => isTagged<ToolTimeoutError>(signal.reason, 'ToolTimeoutError'),
    end: () => {
      isOver = true;
      if (listeners.size > 0) stop();
      workersOf(invocation)?.left(scope);
    },
    heed: () => workersOf(invocation)?.heeds(scope),
    placed,
  };
  return scope;
}
