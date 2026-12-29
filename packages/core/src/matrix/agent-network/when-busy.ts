import type { Envelope } from './envelope.js';

/** What happens to a run that is started while another one goes on in its conversation. */
export type BusyPolicy = 'queue' | 'reject' | 'interrupt' | 'steer' | 'parallel';

/**
 * What to do when a run is started in a conversation (`contextId`, of one principal) in which another
 * one is going on:
 *
 * - `'queue'` (default): it waits, and starts when the ones before it are over, in the order they
 *   came. Up to 100 may wait in a conversation, one more is refused as with `'reject'`.
 * - `'reject'`: it is not started. The call rejects with `ConversationBusyError`, a request gets a
 *   409.
 * - `'interrupt'`: the runs that are going on are cancelled, with those that wait (reason
 *   `interrupted`). The events of those that wait are stored, so no message is lost. The new one
 *   starts when they are over. This takes as long as their agents need to stop, 5 seconds at most;
 *   what they publish until then is in the history the new one reads. A `'parallel'` one that comes
 *   later is left alone, and the new one waits for that as well.
 * - `'steer'`: the event goes into the run that is going on, for a message to an agent that is at
 *   work. The agent takes it when it looks into its `ctx.inbox`, or gets it as its next event. When
 *   that run ends first, a run starts with it, in its turn. So the event is handled in any case, and
 *   it is stored where it is read. Waits as with `'queue'` until then. `app.start` resolves once it
 *   is known which run has the event, with the handle of that run.
 *
 *   An agent that has nothing to do gets it at once, unless others are at work in a run that ends with
 *   an answer (`endsOn`, `until`): that would cut the agent off, so the event waits until they are
 *   done. `ctx.complete()` does cut it off, as nobody can tell that it will be called.
 * - `'parallel'`: it starts at once, next to the others. Their events then alternate in one
 *   history.
 *
 * Or a function that looks at the event the run starts with and says which of them. It is called
 * once, when the run is started in a conversation that was named, and has to answer at once. When it
 * throws, the run is not started and the call rejects with that.
 *
 * ```ts
 * whenBusy: (event) => (UserMessage.is(event) ? 'interrupt' : 'queue'),
 * ```
 *
 * A run starts at once whatever this says when it is given no `contextId`, or when an agent starts
 * it (`ctx.run`, `ctx.start`) in the conversation of its own run. One that an agent starts in another
 * conversation never steers: there `'steer'` is `'queue'`.
 *
 * It does not matter where the other run goes on: processes that share a store with `runs`, such as
 * `createPostgresStore`, act as one. A run of another process hears of it within two seconds.
 */
export type WhenBusy = BusyPolicy | ((event: Envelope) => BusyPolicy);

const policies: ReadonlySet<unknown> = new Set<BusyPolicy>([
  'queue',
  'reject',
  'interrupt',
  'steer',
  'parallel',
]);

function assertPolicy(value: unknown, where: string): asserts value is BusyPolicy {
  if (policies.has(value)) return;
  const expected = [...policies].map((policy) => JSON.stringify(policy)).join(', ');
  throw new Error(`${where}: whenBusy must be one of ${expected}, got ${String(value)}`);
}

/** @internal `whenBusy` as it was given, once it is checked: throws for what is no policy. */
export function pickWhenBusy(whenBusy: WhenBusy | undefined, where: string): WhenBusy | undefined {
  if (whenBusy !== undefined && typeof whenBusy !== 'function') assertPolicy(whenBusy, where);
  return whenBusy;
}

/** @internal What `whenBusy` says about a run that starts with `event`. */
export function policyFor(whenBusy: WhenBusy, event: Envelope, where: string): BusyPolicy {
  if (typeof whenBusy !== 'function') return whenBusy;
  const policy = whenBusy(event);
  assertPolicy(policy, where);
  return policy;
}
