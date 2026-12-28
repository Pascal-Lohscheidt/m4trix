import type {
  ChatModel,
  ModelFinishReason,
  ModelPart,
  ModelRequest,
} from '../matrix/model/chat-model.js';
import { untilAborted } from '../matrix/model/read-parts.js';
import type { UsageReport } from '../matrix/usage.js';

/** One answer: its text, or what else is in it, streamed in the order of the fields here. */
export type ScriptedTurn =
  | string
  | {
      readonly reasoning?: string;
      /** An array is streamed piece by piece. */
      readonly text?: string | ReadonlyArray<string>;
      /** Goes on once this resolves: time to look at what happens while the model is speaking. */
      readonly waitFor?: Promise<unknown>;
      readonly toolCalls?: ReadonlyArray<ScriptedToolCall>;
      /** Thrown instead of a finish. For `withRetry` give it a `status`, such as 529. */
      readonly error?: unknown;
      /** Default: `tool-calls` when there are some, else `stop`. */
      readonly finishReason?: ModelFinishReason;
      readonly usage?: UsageReport;
    };

export type ScriptedToolCall = {
  readonly toolName: string;
  /** Default `{}`. */
  readonly input?: unknown;
  /** Text that is not valid JSON, in place of `input`. */
  readonly invalidInput?: string;
  /** Default `call-1`, `call-2`, … */
  readonly toolCallId?: string;
};

export type ScriptedModel = ChatModel & {
  /** What the model was asked, one per call: copies, as JSON would carry them. */
  readonly requests: ReadonlyArray<ModelRequest>;
};

/** What a `scriptedModel` answers: its turns in order, or a function that says the next one. */
export type ModelScript = ReadonlyArray<ScriptedTurn> | ((request: ModelRequest) => ScriptedTurn);

/**
 * A model for tests: answers with the turns of a script, one per call, and keeps the requests.
 *
 * ```ts
 * const model = scriptedModel([
 *   { text: 'Let me look.', toolCalls: [{ toolName: 'search', input: { q: 'm4trix' } }] },
 *   'It is a framework.',
 * ]);
 * ```
 *
 * For a demo, or a test that goes on for as long as it likes, give it a function: it gets each
 * request and returns the turn that answers it.
 *
 * ```ts
 * const model = scriptedModel(({ messages }) => `This is message ${messages.length}.`);
 * ```
 *
 * Its id is `scripted`. For two in one test: `{ ...scriptedModel([…]), id: 'backup' }`.
 */
export function scriptedModel(script: ModelScript): ScriptedModel {
  const requests: ModelRequest[] = [];
  let toolCalls = 0;

  async function* play(turn: Exclude<ScriptedTurn, string>): AsyncGenerator<ModelPart> {
    if (turn.reasoning !== undefined) yield { type: 'reasoning-delta', text: turn.reasoning };
    const { text = [] } = turn;
    for (const piece of typeof text === 'string' ? [text] : text) {
      yield { type: 'text-delta', text: piece };
    }
    await turn.waitFor;
    for (const { toolName, input = {}, invalidInput, toolCallId } of turn.toolCalls ?? []) {
      if (toolCallId === undefined) toolCalls += 1;
      yield {
        type: 'tool-call',
        toolCallId: toolCallId ?? `call-${toolCalls}`,
        toolName,
        ...(invalidInput === undefined ? { input } : { invalidInput }),
      };
    }
    if (turn.error !== undefined) throw turn.error;
    yield {
      type: 'finish',
      finishReason: turn.finishReason ?? (turn.toolCalls?.length ? 'tool-calls' : 'stop'),
      ...(turn.usage ? { usage: turn.usage } : {}),
    };
  }

  return {
    id: 'scripted',
    requests,
    async *stream(request, { signal } = {}) {
      signal?.throwIfAborted();
      requests.push(JSON.parse(JSON.stringify(request)));
      const turn = typeof script === 'function' ? script(request) : turnOf(script, requests);
      yield* untilAborted(play(typeof turn === 'string' ? { text: turn } : turn), signal);
    },
  };
}

/** The turn that answers the last of `requests`. */
function turnOf(
  turns: ReadonlyArray<ScriptedTurn>,
  requests: ReadonlyArray<ModelRequest>,
): ScriptedTurn {
  const turn = turns[requests.length - 1];
  if (turn === undefined) throw new Error(scriptIsOver(turns.length, requests));
  return turn;
}

function scriptIsOver(turns: number, requests: ReadonlyArray<ModelRequest>): string {
  const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const last = requests[requests.length - 1]?.messages.slice(-1)[0];
  return (
    `scriptedModel has ${count(turns, 'turn')}, but was called ${count(requests.length, 'time')}. ` +
    (last ? `Last message: ${JSON.stringify(last)}` : 'There were no messages.')
  );
}
