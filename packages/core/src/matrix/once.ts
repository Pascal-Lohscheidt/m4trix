import { Result } from 'effect';
import { plainJsonOf } from './agent-network/stored-payload.js';
import { handled } from './validation.js';

/** What the function of `ctx.once` gets. */
export type OnceControls = {
  /**
   * The same text whenever this step is taken, also after a crash, and no other step has it: 64
   * letters and digits. Give it to a service that takes one, such as Stripe. When the process dies
   * after your function has done its work and before its result is stored, the function runs again:
   * by this key the service knows that it has done that already.
   *
   * Another run has another key. For what somebody may ask for twice, such as the payment of an order,
   * give the service the id of the order instead.
   */
  readonly idempotencyKey: string;
  /** Aborted when the run ends; for a tool also when its time is up. */
  readonly signal: AbortSignal;
};

/**
 * Takes a step whose result is stored: `await once('charge', () => pay(...))`. When the process dies
 * later and the logic runs again in another one, this gives the stored result, and `fn` does not run
 * another time. Use it for what must not happen twice, such as a payment, and for what comes out
 * differently each time, such as the answer of a model or a random id.
 *
 * ```ts
 * const receipt = await once('charge', async ({ signal }) => {
 *   const { id } = await payments.charge({ amount }, { idempotencyKey: orderId, signal });
 *   return { id };
 * });
 * ```
 *
 * - `key` names the step. Each step of the logic needs one of its own, for this one event: in a loop,
 *   take the id of the item into it. Rejects when the key was used before. A tool call has keys of its
 *   own, and a step that worked is not taken again when the tool is tried again (`.retry`). After a
 *   crash the call is known by its `toolCallId`, or by its input when you gave it none.
 * - What `fn` returns has to be plain data that JSON can hold. Rejects when it is not, and names where:
 *   turn a `Date` into text, and return the fields that you need instead of an instance of a class.
 *   Nothing (`undefined`) is fine.
 * - When `fn` throws, this rejects with that error and stores nothing. The key is free again.
 * - A process that was silent for longer than its `lease` may have lost the run. Then `fn` does not run
 *   before the store has answered that the run is still this one's. If it is not, this rejects.
 * - When the app stops and the run moves to another process, `fn` has 5 seconds to finish if it has
 *   begun by then. If it has not, this rejects, and the step is taken there.
 * - When you rename a key, runs that are under way take the step again. The same goes for the events
 *   and the agent names around it.
 * - What `fn` reports with `reportUsage` is not counted again after a crash. Return the usage, and
 *   report it after this.
 *
 * Only a store that several processes share keeps results. With any other one, and outside of a
 * network, this just runs `fn`.
 */
export type OnceFn = <T>(key: string, fn: (controls: OnceControls) => T | Promise<T>) => Promise<T>;

/** A result as it is stored, and the key it is for: that is only there for who reads the store. */
export type OnceNote = { readonly key: string; readonly value?: unknown };

/** @internal The steps of one invocation of an agent, its tools included. */
export type Once = {
  /** `once` for the logic of the agent, or for one try of a tool call. */
  readonly within: (call: {
    readonly signal: AbortSignal;
    readonly tool?: { readonly name: string; readonly toolCallId: string } | undefined;
  }) => OnceFn;
};

/** @internal */
export function createOnce(of: {
  readonly runId: string;
  readonly agentId: string | undefined;
  /** The event that the agent handles. */
  readonly eventId: string;
  /** What a process before this one has stored for a step of the call of a tool, or of the agent. */
  readonly find?: (id: string, toolCallId: string | undefined) => OnceNote | undefined;
  /**
   * Resolves once a function may run, for the call of a tool or the agent itself. When it must not, it
   * rejects, or never settles.
   */
  readonly mayBegin?: (toolCallId: string | undefined) => Promise<void>;
  /**
   * Stores it, and resolves with what is stored for the step then: that of another process, if one
   * was faster.
   */
  readonly keep?: (id: string, note: OnceNote) => Promise<OnceNote>;
}): Once {
  const { runId, agentId, eventId, find, mayBegin, keep = async (_id, note) => note } = of;
  /** The steps taken here, by their ids: those that work, and those that are under way. */
  const steps = new Map<string, Promise<OnceNote>>();
  return {
    within: ({ signal, tool }) => {
      const used = new Set<string>();
      const who = tool
        ? `the call of tool "${tool.name}"`
        : agentId === undefined
          ? 'the agent'
          : `agent "${agentId}"`;
      return (key, fn) =>
        handled(
          (async () => {
            assertStep(key, fn);
            if (used.has(key)) throw new Error(usedBefore(key, who));
            used.add(key);
            const id = await idOf([runId, agentId, eventId, tool?.toolCallId, key]);
            const takeStep = async (): Promise<OnceNote> => {
              await mayBegin?.(tool?.toolCallId);
              const result: unknown = await fn({ idempotencyKey: id, signal });
              const json = plainJsonOf(result);
              if (Result.isFailure(json)) throw new Error(notPlain(key, json.failure));
              return keep(id, { key, value: json.success });
            };
            const known = find?.(id, tool?.toolCallId);
            const step = steps.get(id) ?? (known ? Promise.resolve(known) : takeStep());
            steps.set(id, step);
            try {
              const { value } = await step;
              // What the caller does to it changes nothing for the next one who asks.
              return structuredClone(value) as never;
            } catch (error) {
              steps.delete(id);
              used.delete(key);
              throw error;
            }
          })(),
        );
    },
  };
}

function assertStep(key: unknown, fn: unknown): void {
  if (typeof key !== 'string' || key === '') {
    throw new TypeError(
      `ctx.once(key, fn): key has to be a text that names the step, got ${JSON.stringify(key)}`,
    );
  }
  if (typeof fn !== 'function') {
    throw new TypeError(`ctx.once(${JSON.stringify(key)}, fn): fn has to be a function`);
  }
}

const usedBefore = (key: string, who: string): string =>
  `ctx.once(${JSON.stringify(key)}): ${who} has used this key before, for the same event. Give every ` +
  `step a key of its own. In a loop, add what the step is about: once(\`${key}:\${item.id}\`, ...)`;

const notPlain = (key: string, { path, what }: { path: string; what: string }): string =>
  `ctx.once(${JSON.stringify(key)}): its result cannot be stored, as there is ${what}` +
  `${path === '' ? '' : ` at ${path}`}. Its function has run. Return plain data from it: the fields ` +
  'that you need, and a date as text';

/** Tells one step from all others, in a form that every service takes. */
async function idOf(parts: ReadonlyArray<string | undefined>): Promise<string> {
  const text = JSON.stringify(parts.map((part) => part ?? null));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
