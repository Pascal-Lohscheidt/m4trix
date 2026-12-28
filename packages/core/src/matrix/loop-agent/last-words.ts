import { toolCallsOf } from '../chat/conversation.js';
import { AssistantMessage, AssistantStep } from '../chat/events.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import type { Draft, LoopRun } from './loop-run.js';
import { partsOf, textOf } from './model-step.js';

/**
 * Does `turn` for as long as its run goes on, and waits for nothing after that: a tool or a hook may
 * never come back. When the run is cancelled while the model speaks, the text so far is the answer.
 */
export async function untilStopped(
  run: Omit<LoopRun, 'drafts' | 'reportAnswer'>,
  turn: (run: LoopRun) => Promise<void>,
): Promise<void> {
  const { signal } = run;
  let draftNow: (() => Draft) | undefined;
  /** Fails the run when what the model said last has used up its budget. */
  let checkBudget = (): void => {};
  const turnRun: LoopRun = {
    ...run,
    emit: (event) => {
      // What is not in the conversation by then stays out: the page has told the user so.
      if (signal.aborted) return;
      const isSaid = event.name === AssistantStep.name || event.name === AssistantMessage.name;
      if (!isSaid) return run.emit(event);
      draftNow = undefined;
      const { message } = event.payload as { readonly message: ModelAssistantMessage };
      const isAnswer = event.name === AssistantMessage.name || toolCallsOf(message).length === 0;
      // The calls of a step would cost more. An answer is paid for, whatever comes after it.
      if (!isAnswer) checkBudget();
      run.emit(event);
      if (isAnswer) checkBudget();
    },
    reportAnswer: (usage) => {
      const checkLater = (check: () => void): void => {
        checkBudget = check;
      };
      run.reportUsage(usage, { checkLater });
    },
    drafts: (draft) => {
      draftNow = draft;
    },
  };
  const stopped = new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  try {
    await Promise.race([turn(turnRun), stopped]);
  } finally {
    // Also for what never became a step or an answer.
    checkBudget();
  }
  if (signal.aborted && draftNow) await sayLast(run, draftNow());
}

/** Of a run that ended for another reason than a cancel, the runtime takes no last words. */
async function sayLast(run: Pick<LoopRun, 'emit'>, { messageId, message }: Draft): Promise<void> {
  // The hook may throw, because of the stop or not. Without it nobody knows what may be stored.
  const said = await message.catch(() => undefined);
  if (!said || textOf(said).trim() === '') return;
  // Its calls will not run.
  const content = partsOf(said).filter((part) => part.type !== 'tool-call');
  const last = { ...said, content };
  run.emit(
    AssistantMessage.make({ messageId, text: textOf(last), message: last, stopped: 'cancelled' }),
  );
}
