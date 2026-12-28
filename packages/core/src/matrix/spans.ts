import { Effect, Tracer } from 'effect';

/**
 * `effect` in a span, for the tracer of Effect that a network may be started with. The one that is
 * there without that keeps nothing: then there is no span, and nobody asks for its `attributes`.
 */
export const inSpan = <A, E>(
  effect: Effect.Effect<A, E>,
  name: string,
  attributes: () => Record<string, unknown>,
): Effect.Effect<A, E> =>
  Effect.flatMap(Effect.tracer, (tracer) =>
    tracer === Tracer.nativeTracer
      ? effect
      : // Where in the runtime it is made tells nobody anything.
        Effect.withSpan(effect, name, { attributes: attributes(), captureStackTrace: false }),
  );
