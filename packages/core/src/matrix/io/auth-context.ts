import type { AuthContext, SentEvent } from './types.js';

/** @internal `read`, called once at most: `auth` may ask for what the run then begins with. */
export function once<A>(read: () => Promise<A>): () => Promise<A> {
  let reading: Promise<A> | undefined;
  return () => {
    if (!reading) {
      reading = read();
      // An `auth` that asks and does not wait must not end the process when the request is wrong.
      reading.catch(() => {});
    }
    return reading;
  };
}

/** @internal What `auth` can ask about a request that begins a run with what `read` gives. */
export const beginsWith = (read: () => Promise<SentEvent>): AuthContext => ({
  event: once(async () => {
    const { name, payload } = await read();
    return { name, payload };
  }),
});

/** @internal The same for a request that begins none. */
export const beginsNothing: AuthContext = { event: async () => undefined };
