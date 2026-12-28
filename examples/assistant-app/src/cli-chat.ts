import { stdin, stdout } from 'node:process';
import * as readline from 'node:readline/promises';
import type { AssistantClient, TurnEvent } from './client/trpc.js';

type EventNamed<Name extends TurnEvent['name']> = Extract<TurnEvent, { name: Name }>;

type RenderState = {
  assistantBlockStarted: boolean;
  answerStarted: boolean;
  /** The names of the tools at work, by the id of their call. */
  activeTools: Map<string, string>;
  spinnerFrame: number;
  spinnerTimer: NodeJS.Timeout | undefined;
};

const isInteractive = stdout.isTTY;
const useColor = isInteractive && process.env.NO_COLOR == null;
const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
/** Indent for tool lines and streamed reply under the assistant block. */
const ASSISTANT_INDENT = '  ';

function color(code: number, text: string): string {
  return useColor ? `\u001b[${code}m${text}\u001b[0m` : text;
}

const style = {
  accent: (text: string) => color(36, text),
  dim: (text: string) => color(2, text),
  error: (text: string) => color(31, text),
  ok: (text: string) => color(32, text),
  warn: (text: string) => color(33, text),
  bold: (text: string) => color(1, text),
};

function renderHeader(): void {
  stdout.write(
    `${style.bold(style.accent('m4trix assistant'))} ${style.dim('(/exit to quit, /new to reset, Ctrl+C to stop an answer)')}\n`,
  );
}

function clearToolLine(): void {
  if (!isInteractive) return;
  stdout.write('\r\u001b[2K');
}

function renderActiveToolLine(state: RenderState): void {
  if (!isInteractive || state.activeTools.size === 0 || state.answerStarted) return;

  const frame = spinnerFrames[state.spinnerFrame % spinnerFrames.length] ?? '*';
  const tools = [...state.activeTools.values()].join(', ');
  clearToolLine();
  stdout.write(
    indented(
      `${style.accent(frame)} ${style.dim('tool')} ${style.warn(tools)} ${style.dim('running')}`,
    ),
  );
}

function startSpinner(state: RenderState): void {
  if (!isInteractive || state.spinnerTimer || state.answerStarted) return;

  state.spinnerTimer = setInterval(() => {
    state.spinnerFrame += 1;
    renderActiveToolLine(state);
  }, 120);
}

function stopSpinner(state: RenderState): void {
  if (!state.spinnerTimer) return;
  clearInterval(state.spinnerTimer);
  state.spinnerTimer = undefined;
}

function cleanupRenderState(state: RenderState): void {
  stopSpinner(state);
  clearToolLine();
}

/** Print the assistant section header once per reply (before tools or streamed text). */
function ensureAssistantBlock(state: RenderState): void {
  if (state.assistantBlockStarted) return;
  cleanupRenderState(state);
  state.assistantBlockStarted = true;
  stdout.write(`${style.bold(style.accent('assistant'))}\n`);
}

function indented(text: string): string {
  return `${ASSISTANT_INDENT}${text}`;
}

function renderAssistantPrefix(state: RenderState): void {
  if (state.answerStarted) return;
  ensureAssistantBlock(state);
  state.answerStarted = true;
  stdout.write(indented(`${style.dim('>')} `));
}

/** Ends the line of the text so far. What comes next starts a new one. */
function endAnswer(state: RenderState): void {
  if (state.answerStarted) stdout.write('\n');
  state.answerStarted = false;
}

function renderToolEvent(
  { name, payload, meta }: EventNamed<'tool-started' | 'tool-finished'>,
  state: RenderState,
): void {
  const { toolCallId } = payload;
  // Of a run that was begun in this turn, and those are the runs of the sub-agents.
  const toolName = meta.parentRunId ? `sub-agent › ${payload.toolName}` : payload.toolName;

  ensureAssistantBlock(state);
  endAnswer(state);

  if (name === 'tool-started') {
    state.activeTools.set(toolCallId, toolName);
    startSpinner(state);
    renderActiveToolLine(state);
    if (!isInteractive) writeToolLine(style.dim('tool'), toolName, 'running...');
    return;
  }

  state.activeTools.delete(toolCallId);
  if (state.activeTools.size === 0) stopSpinner(state);
  clearToolLine();
  if (payload.error === undefined) writeToolLine(style.ok('✓'), toolName);
  else writeToolLine(style.error('✗'), toolName, payload.error);
  renderActiveToolLine(state);
}

function writeToolLine(mark: string, toolName: string, detail = ''): void {
  stdout.write(indented(`${mark} ${style.warn(toolName)} ${detail}\n`));
}

/** Visible width of content inside the approval box (after `│ `). */
const APPROVAL_INNER_WIDTH = 68;
const APPROVAL_BOX_RULE_LEN = 70;

/**
 * Writes the whole text, in lines that fit the box: nobody should approve what they cannot see.
 * That is also why control characters, which could change what the terminal shows, are spelled out.
 */
function writeApprovalField(label: string, text: string): void {
  const visible = text.replace(
    /[^\P{C}\n]/gu,
    (character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
  );
  const fitting = new RegExp(`.{1,${APPROVAL_INNER_WIDTH - label.length}}`, 'gu');
  const lines = visible.split('\n').flatMap((line) => line.match(fitting) ?? ['']);
  for (const [index, line] of lines.entries()) {
    const start = index === 0 ? style.bold(label) : ' '.repeat(label.length);
    stdout.write(indented(`${style.dim('│')} ${start}${line}\n`));
  }
}

type Ask = (question: string) => Promise<string>;

async function handleCommandApproval(
  { payload, meta }: EventNamed<'command-approval-requested'>,
  state: RenderState,
  client: AssistantClient,
  ask: Ask,
): Promise<void> {
  endAnswer(state);
  cleanupRenderState(state);
  ensureAssistantBlock(state);

  stdout.write('\n');
  stdout.write(indented(`${style.warn('shell command approval required')}\n`));
  stdout.write(indented(`${style.dim(`┌${'─'.repeat(APPROVAL_BOX_RULE_LEN)}`)}\n`));
  writeApprovalField('$ ', payload.command);
  writeApprovalField('cwd: ', payload.cwd);
  if (payload.reason) writeApprovalField('why: ', payload.reason);
  stdout.write(indented(`${style.dim(`└${'─'.repeat(APPROVAL_BOX_RULE_LEN)}`)}\n`));
  stdout.write(
    indented(
      `${style.dim('Runs on the server under agent-tmp after you approve. Nothing executes until you answer.')}\n`,
    ),
  );

  const answer = await ask(indented(`${style.bold('Approve?')} ${style.dim('[y/N]')} `));
  const approved = /^y(es)?$/i.test(answer.trim());
  const delivered = await client.chat.resolveCommandApproval.mutate({ to: meta, approved });

  const outcome = !delivered
    ? style.error('too late: the assistant no longer waits for this')
    : approved
      ? `${style.ok('approved')} ${style.dim('— executing on server…')}`
      : style.dim('denied — command was not run');
  stdout.write(indented(`${outcome}\n`));
  startSpinner(state);
}

/** Sends a message and shows what the assistant does until its turn is over. */
async function runTurn(
  client: AssistantClient,
  input: { text: string; contextId: string },
  ask: Ask,
  signal: AbortSignal,
): Promise<void> {
  const state: RenderState = {
    assistantBlockStarted: false,
    answerStarted: false,
    activeTools: new Map(),
    spinnerFrame: 0,
    spinnerTimer: undefined,
  };

  try {
    for await (const event of await client.chat.send.mutate(input, { signal })) {
      switch (event.name) {
        case 'reply-delta':
          renderAssistantPrefix(state);
          stdout.write(event.payload.text);
          break;
        case 'tool-started':
        case 'tool-finished':
          renderToolEvent(event, state);
          break;
        case 'command-approval-requested':
          await handleCommandApproval(event, state, client, ask);
      }
    }
  } finally {
    endAnswer(state);
    cleanupRenderState(state);
    stdout.write('\n');
  }
}

export async function runChatRepl(client: AssistantClient): Promise<void> {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  /** Aborts when there is no more input: Ctrl+C at the prompt, Ctrl+D, or the end of a pipe. */
  const inputEnd = new AbortController();
  /** Aborts the turn that is going on. */
  let turn: AbortController | undefined;
  rl.on('close', () => inputEnd.abort());
  rl.on('SIGINT', () => (turn ? turn.abort() : rl.close()));

  let contextId = crypto.randomUUID();
  renderHeader();

  while (!inputEnd.signal.aborted) {
    const line = await rl
      .question(`${style.bold('you')} ${style.dim('>')} `, { signal: inputEnd.signal })
      .catch(() => '/exit');
    const text = line.trim();

    if (!text) continue;
    if (text === '/exit' || text === '/quit') break;
    if (text === '/new') {
      contextId = crypto.randomUUID();
      stdout.write(`${style.ok('Started a new conversation.')}\n`);
      continue;
    }

    turn = new AbortController();
    const { signal } = turn;
    const ask: Ask = (question) =>
      rl.question(question, { signal: AbortSignal.any([signal, inputEnd.signal]) });
    try {
      await runTurn(client, { text, contextId }, ask, signal);
    } catch (error) {
      if (signal.aborted) stdout.write(`${style.dim('stopped')}\n`);
      else
        stdout.write(`${style.error('error')} ${error instanceof Error ? error.message : error}\n`);
    }
    turn = undefined;
  }
  rl.close();
}
