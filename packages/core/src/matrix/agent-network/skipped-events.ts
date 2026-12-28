import type { FoldSkip } from '../context/context-fold.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetricHandler } from '../metrics.js';

/**
 * How many skipped events (per fold and reason) a plane remembers as reported, so a fold read
 * again from the start (cold) does not warn about them again. Beyond it, the least recently seen
 * is forgotten and may warn again.
 */
const SKIPS_REMEMBERED = 1_000;

/**
 * Reports events a fold read left out (`FoldReaderOptions.onSkip`), each once while it is
 * remembered (see `SKIPS_REMEMBERED`).
 */
export function createSkipReporter(
  logger: Required<NetworkLogger>,
  metric: NetworkMetricHandler | undefined,
): (skip: FoldSkip) => void {
  /**
   * Skips reported so far, by fold, reason and event id: the `SKIPS_REMEMBERED` least recently
   * seen are forgotten first (a `Set` keeps insertion order; a skip seen again moves to the end).
   */
  const reportedSkips = new Set<string>();

  return (skip) => {
    const { fold, reason, event } = skip;
    const { eventId } = event.meta;
    if (eventId !== undefined) {
      const key = JSON.stringify([fold, reason, eventId]);
      const seen = reportedSkips.delete(key);
      reportedSkips.add(key);
      if (seen) return;
      if (reportedSkips.size > SKIPS_REMEMBERED) {
        reportedSkips.delete(reportedSkips.values().next().value as string);
      }
    }
    metric?.({
      name: 'm4trix.fold.read.skipped',
      kind: 'counter',
      unit: '{event}',
      value: 1,
      attributes: { fold, reason },
    });
    const data = { fold, reason, event: event.name, eventId };
    const id = JSON.stringify(eventId);
    switch (skip.reason) {
      case 'decode':
        logger.warn(
          `[m4trix] fold "${fold}": skipped ${event.name} ${id}, its stored payload does not ` +
            "decode with the event's schema (change event schemas so stored events still " +
            `decode, e.g. make new fields optional): ${skip.error.message}`,
          data,
        );
        return;
      case 'checkpoint':
        logger.warn(
          `[m4trix] fold "${fold}": skipped checkpoint ${id}, it does not decode with the ` +
            "fold's state schema (bump the fold's version when its state changes): " +
            skip.error.message,
          data,
        );
        return;
      case 'missing-segment': {
        const { segment } = skip;
        const kind = segment.kind === undefined ? '' : `, kind ${JSON.stringify(segment.kind)}`;
        logger.warn(
          `[m4trix] fold "${fold}": ${event.name} ${id} attaches to no segment (id ` +
            `${JSON.stringify(segment.id)}${kind}); the state was left as it was (pass ` +
            "onMissing: 'ignore' to attach() when that is expected)",
          { ...data, segment },
        );
      }
    }
  };
}
