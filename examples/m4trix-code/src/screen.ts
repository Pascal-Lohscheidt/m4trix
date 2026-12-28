import {
  AssistantMessage,
  AssistantStep,
  applyChatEvent,
  type ChatMessage,
  type ChatToolPart,
  type Envelope,
  isRunEndEnvelope,
  MessageDiscarded,
  ReasoningDelta,
  type RunEndEnvelope,
  RunLifecycleEvent,
  TextDelta,
  ToolFinished,
  ToolStarted,
} from '@m4trix/core';

type Paint = (text: string) => string;

/** Shows a conversation on a terminal, event by event, and keeps what was shown of it. */
export function createScreen(output: NodeJS.WritableStream & { isTTY?: boolean }) {
  const isPlain = !output.isTTY || Boolean(process.env.NO_COLOR);
  const paint = (code: number): Paint =>
    isPlain ? String : (text) => `\x1b[${code}m${text}\x1b[0m`;
  const bold = paint(1);
  const dim = paint(2);
  const red = paint(31);
  const green = paint(32);
  const yellow = paint(33);
  const cyan = paint(36);

  /**
   * The conversation as core sees it, one event at a time. What the terminal says about a turn comes
   * from here, so that the store and the model do not know something else.
   */
  let messages: ReadonlyArray<ChatMessage> = [];
  const tokens = { input: 0, output: 0 };
  let isAtLineStart = true;
  /** What the newest line is about: a tool call, a note, or a kind of text. */
  let topic = '';

  const write = (text: string, color: Paint = String) => {
    output.write(color(visible(text)));
    isAtLineStart = text.endsWith('\n');
  };
  const endLine = () => {
    if (!isAtLineStart) write('\n');
  };
  const line = (text: string, color?: Paint) => {
    endLine();
    write(text, color);
    write('\n');
    topic = '';
  };
  const stream = (kind: 'text' | 'reasoning', text: string, color?: Paint) => {
    if (topic !== kind) endLine();
    write(text, color);
    topic = kind;
  };
  /** Says something about the turn, once in a row. */
  const note = (text: string) => {
    if (topic === text) return;
    line(`  ⎿  ${text}`, dim);
    topic = text;
  };

  const calls = (): ChatToolPart[] =>
    (messages[messages.length - 1]?.parts ?? []).flatMap((part) =>
      part.type === 'tool-call' ? [part] : [],
    );

  /** The line above what is said about a call, unless it is there. */
  const headline = (toolCallId: string, toolName: string) => {
    if (topic === toolCallId) return;
    const call = calls().find((each) => each.toolCallId === toolCallId);
    endLine();
    write('⏺ ', cyan);
    write(toolName, bold);
    write(`(${call ? mainInputOf(call) : ''})\n`);
    topic = toolCallId;
  };

  /** A turn ended without an answer: says what is lost, and what may have happened. */
  const cutOff = (end: RunEndEnvelope, wasWriting: boolean) => {
    if (wasWriting) note('What it was writing is not kept: the model will not know of it.');
    for (const { toolCallId, toolName } of calls().filter(({ state }) => state === 'running')) {
      headline(toolCallId, toolName);
      line('  ⎿  Interrupted. It may have taken effect, and the model is told so.', yellow);
    }
    if (end.name === RunLifecycleEvent.failed) {
      line(`✗ turn failed (${end.payload.error.kind}): ${end.payload.error.message}`, red);
    } else line('✗ turn cancelled', yellow);
  };

  return {
    paint: { bold, dim, yellow },
    line,
    note,

    /** Goes on with a conversation as it is stored. */
    open(conversation: ReadonlyArray<ChatMessage>) {
      messages = conversation;
    },

    /** Whether the newest turn has an answer, or waits for the user. */
    isSettled() {
      const newest = messages[messages.length - 1];
      return !newest || (newest.role === 'assistant' && newest.status !== 'running');
    },

    /** The calls that wait for the user to say yes or no. */
    waitingCalls: () => calls().filter(({ state }) => state === 'awaiting-approval'),

    /** A turn begins, and counts its tokens. */
    begin() {
      tokens.input = 0;
      tokens.output = 0;
    },

    /** Shows an event of a run. */
    show(event: Envelope) {
      const wasWriting = messages[messages.length - 1]?.parts.some((part) => 'streaming' in part);
      messages = applyChatEvent(messages, event);

      if (TextDelta.is(event)) stream('text', event.payload.text);
      else if (ReasoningDelta.is(event)) stream('reasoning', event.payload.text, dim);
      else if (MessageDiscarded.is(event)) note('It starts over: what it wrote so far is void.');
      else if (AssistantStep.is(event)) endLine();
      else if (ToolStarted.is(event)) headline(event.payload.toolCallId, event.payload.toolName);
      else if (ToolFinished.is(event)) {
        const { toolCallId, toolName, output: result, isError } = event.payload;
        headline(toolCallId, toolName);
        line(`  ⎿  ${preview(String(result))}`, isError ? red : dim);
      } else if (AssistantMessage.is(event)) {
        endLine();
        const { stopped } = event.payload;
        if (stopped) line(stopped === 'max-steps' ? OUT_OF_STEPS : `Cut off (${stopped}).`, yellow);
      } else if (isRunEndEnvelope(event)) {
        tokens.input += event.payload.usage?.inputTokens ?? 0;
        tokens.output += event.payload.usage?.outputTokens ?? 0;
        if (event.name !== RunLifecycleEvent.completed) cutOff(event, wasWriting === true);
      }
    },

    /** Shows what a call will do once the user says yes. */
    propose({ toolName, input }: ChatToolPart) {
      const { path, content, old_string, new_string, replace_all, command } = fieldsOf(input);
      if (toolName === 'write_file') {
        line(`  ? Write ${path}`, yellow);
        line(block(content), dim);
      } else if (toolName === 'edit_file') {
        line(`  ? Edit ${path}${replace_all ? ' (every occurrence)' : ''}`, yellow);
        line(block(old_string, '- '), red);
        line(block(new_string, '+ '), green);
      } else {
        line(`  ? Run: ${toolName === 'bash' ? command : JSON.stringify(input)}`, yellow);
      }
    },

    /** The turn has its answer. */
    done() {
      const [read, written] = [tokens.input, tokens.output].map((n) => n.toLocaleString('en-US'));
      const isCounted = tokens.input + tokens.output > 0;
      line(`✓ done${isCounted ? ` · ${read} in / ${written} out tokens` : ''}`, dim);
    },
  };
}

const OUT_OF_STEPS = 'Stopped at --max-steps: the model had to answer with what it had.';

const fieldsOf = (input: unknown): Record<string, unknown> =>
  typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};

/** What a call is about, in one line. */
function mainInputOf({ toolName, input }: ChatToolPart): string {
  const { command, path, pattern } = fieldsOf(input);
  const [first = ''] = String(command ?? pattern ?? path ?? '').split('\n');
  return first.slice(0, 100) + (toolName === 'grep' && path ? ` in ${path}` : '');
}

/** Text for the user to judge. When it is long, says how much of it is not there. */
function block(text: unknown, mark = ''): string {
  const lines = String(text).split('\n');
  const shown = lines.slice(0, 40).map((line) => `    ${mark}${line}`);
  if (lines.length > shown.length) shown.push(`    … ${lines.length - shown.length} more lines`);
  return shown.join('\n');
}

/** The beginning of what a tool returned. */
function preview(result: string): string {
  const lines = result.trimEnd().split('\n');
  const shown = lines.slice(0, 4).map((line) => line.slice(0, 160));
  if (lines.length > shown.length) shown.push(`… +${lines.length - shown.length} lines`);
  return shown.join('\n     ');
}

/**
 * Text that a model, a file or a command wrote, with its control characters spelled out: they could
 * hide a part of the command that the user is asked to allow.
 */
const visible = (text: string): string =>
  text
    .replaceAll('\r\n', '\n')
    .replace(
      /(?![\n\t])[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
