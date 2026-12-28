import {
  ApprovalDecided,
  type ChatModel,
  type ChatToolPart,
  Conversation,
  chatMessages,
  LoopAgent,
  type UnboundEvent,
  UserMessage,
} from '@m4trix/core';
import { createCoder, loadInstructions } from './agent.js';
import type { CliArgs } from './args.js';
import { openPrompt } from './prompt.js';
import { createScreen } from './screen.js';
import { memorySession, openSession } from './session.js';
import { createWorkspace } from './tools.js';

export type ProgramOptions = {
  args: CliArgs;
  model: ChatModel;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream & { isTTY?: boolean };
};

/** Talks with the user until they leave, or answers one prompt (`-p`). Resolves with the exit code. */
export async function runProgram({ args, model, input, output }: ProgramOptions): Promise<number> {
  const screen = createScreen(output);
  const { bold, dim, yellow } = screen.paint;
  const session = args.session === undefined ? memorySession() : await openSession(args.session);

  const coder = createCoder({
    model,
    root: args.root,
    instructions: await loadInstructions(args.root),
    maxSteps: args.maxSteps,
    contextTokens: args.contextBudget,
    onRetry: ({ error, delay }) => {
      const reason = (error as Error).message.replace(/\.?$/, '.');
      screen.note(`${reason} Asking again in ${(delay / 1000).toFixed(1)} s.`);
    },
    onSummary: () => screen.note('The conversation got long: summarizing its older part.'),
  });
  const network = LoopAgent.network(coder, {
    store: session.store,
    consoleTracing: args.trace,
  });
  const app = await network.start({
    layers: { Workspace: createWorkspace(args.root) },
    maxDuration: '2 hours', // of a run; builds and tests take their time
  });

  /** Of the turn that is going on. */
  let turn: AbortController | undefined;
  const prompt = openPrompt(input, output, interrupt);
  process.on('SIGINT', interrupt);

  /** Ctrl+C cancels the turn; when there is none, or when it does not end, it leaves. */
  function interrupt(): void {
    if (!turn) prompt.close();
    else if (turn.signal.aborted) process.exit(130);
    else turn.abort();
  }

  /** What the user says about a call that needs a yes; `undefined` when they do not decide. */
  async function decide(call: ChatToolPart, signal: AbortSignal) {
    screen.propose(call);
    if (args.yes) {
      screen.line('    (allowed by --yes)', dim);
      return { approved: true };
    }
    const question = yellow('    Allow? [y/N/reason] ');
    const answer = (await prompt.ask(question, { signal, isDecision: true }))?.trim();
    if (answer === undefined) return undefined;
    if (/^y(es)?$/i.test(answer)) return { approved: true };
    return { approved: false, reason: /^(no?)?$/i.test(answer) ? undefined : answer };
  }

  /**
   * One turn: a message, or without one the calls that still wait for a decision. The run of a
   * turn ends when calls need a yes, and each decision goes on in another run. Resolves with
   * whether there is an answer.
   */
  async function takeTurn(text?: string): Promise<boolean> {
    turn = new AbortController();
    const { signal } = turn;
    screen.begin();
    try {
      let next: UnboundEvent | undefined =
        text === undefined ? undefined : UserMessage.make({ text });
      while (!signal.aborted) {
        if (next) {
          const run = await app.start(next, { contextId: session.contextId, signal });
          for await (const event of run.events()) screen.show(event);
          if ((await run.outcome()).status !== 'completed') return false;
        }
        const [call] = screen.waitingCalls();
        if (!call) {
          screen.done();
          return true;
        }
        const decision = await decide(call, signal);
        if (!decision) break;
        next = ApprovalDecided.make({ toolCallId: call.toolCallId, ...decision });
      }
      screen.line('✗ left undecided: your next message refuses it', yellow);
      return false;
    } finally {
      turn = undefined;
    }
  }

  async function openConversation(): Promise<void> {
    const { contextId } = session;
    screen.open(chatMessages(await app.fold(Conversation, { contextId })));
  }

  try {
    screen.line(`m4trix-code · ${model.id} · ${args.root}`, dim);
    if (args.session !== undefined) {
      const what = session.resumed ? 'continues conversation' : 'new conversation';
      screen.line(`session ${args.session} · ${what} ${session.contextId}`, dim);
    }
    await openConversation();
    if (args.print !== undefined) return (await takeTurn(args.print)) ? 0 : 1;

    if (!screen.isSettled()) screen.line('The last turn was cut off.', dim);
    if (screen.waitingCalls().length > 0) await takeTurn();
    while (true) {
      output.write('\n');
      const text = (await prompt.ask(bold('> ')))?.trim();
      if (text === undefined || text === '/exit' || text === '/quit') return 0;
      if (text === '/help') screen.line('Commands: /clear, /help, /exit', dim);
      else if (text === '/clear') {
        // The old conversation stays in the session's store; the next start continues the new one.
        await session.newContext();
        await openConversation();
        screen.line('Started a fresh conversation.', dim);
      } else if (text) await takeTurn(text);
    }
  } finally {
    process.off('SIGINT', interrupt);
    prompt.close();
    await app.stop();
  }
}
