import type { AgentNetworkStore, StoredEvent } from './agent-network-store.js';

/**
 * `store`, whose writes all pass `write`: also the first and the last event of a run, which its
 * ledger takes along when it opens and closes that. `write` does something before or after `goOn`,
 * which writes, or it fails instead. `goOn` resolves with false when nothing was written, as the
 * conversation was busy.
 */
export function onEachWrite(
  store: AgentNetworkStore,
  write: (event: StoredEvent, goOn: () => Promise<boolean>) => Promise<unknown>,
): AgentNetworkStore {
  const { runs } = store;
  /** Has `ask` made by `write`, and answers what it answered. */
  const through = async <A>(
    event: StoredEvent | undefined,
    ask: () => Promise<A>,
    isWritten: (answer: A) => boolean = () => true,
  ): Promise<A> => {
    if (!event) return ask();
    let answers: readonly A[] = [];
    await write(event, async () => {
      const answer = await ask();
      answers = [answer];
      return isWritten(answer);
    });
    return answers[0] as A;
  };
  return {
    ...store,
    append: (key, event, guard) => through(event, () => store.append(key, event, guard)),
    ...(runs && {
      runs: {
        ...runs,
        open: (run) =>
          through(
            run.start,
            () => runs.open(run),
            ({ status }) => status === 'opened',
          ),
        close: (run, end) => through(end?.event, () => runs.close(run, end)),
      },
    }),
  };
}
