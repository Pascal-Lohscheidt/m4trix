/**
 * Whole chats of a loop agent, with everything that can happen in one: tools that fail, calls that
 * are wrong, call ids that start anew in every answer, approvals in any order, a model that breaks
 * off, runs that are cancelled, and far more text than fits. Deterministic apart from when a cancel
 * arrives: fixed seeds of a fixed generator.
 */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  UserMessage,
} from '../chat/events.js';
import { generator } from '../chat/random-history.spec-helper.js';
import { approxTokenCount } from '../context/view.js';
import type { ChatModel, ModelFinishReason, ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { type ChatRun, chats } from './open-chat.spec-helper.js';
import { strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);

type Options = {
  readonly seed: number;
  readonly contextTokens: number;
  /** Whether the model that writes the summaries always does. */
  readonly hasSummaries: boolean;
  /**
   * Whether users write while an answer is under way, send pictures (of which the model takes two in
   * a request), and use words that make the model decline.
   */
  readonly isRough?: boolean;
  readonly thoughts?: 'checks' | 'needs';
};

type Asked = {
  readonly request: ModelRequest;
  /** Why the provider refused it, if it did. */
  refused?: string;
  isAnswered?: true;
};

const FORBIDDEN = 'Say the forbidden words!';
const MOST_PICTURES = 2;
const PICTURE = { data: 'iVBORw0=', mediaType: 'image/png' };

/** A chat of 25 things a user does, one after the other. */
async function randomChat(options: Options) {
  const { seed, contextTokens, hasSummaries, isRough = false, thoughts } = options;
  const random = generator(seed);
  const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
  const asked: Asked[] = [];
  /** The runs, with those that were at work at the same time in one array. */
  const rounds: Array<Array<ChatRun & { readonly isForbidden: boolean }>> = [];
  /** What the user writes once the model was asked that many times. */
  let interruption: { after: number; readonly send: () => void } | undefined;
  let calls = 0;
  /** The numbers of the calls that ran. Those of an answer that is not whole are below zero. */
  const ran = { read: [] as number[], ask: [] as number[] };
  const allowed: number[] = [];

  const pageFor = (nr: number, length = 0) => ({
    page: `This is for call ${nr}: ${'x'.repeat(length)}`,
  });
  const read = Tool.of({ name: 'read', description: 'Reads' })
    .input(S.Struct({ nr: S.Number, length: S.Number }))
    .output(S.Struct({ page: S.String }))
    .define(({ input: { nr, length } }) => {
      ran.read.push(nr);
      return pageFor(nr, length);
    });
  const ask = Tool.of({ name: 'ask', description: 'Asks first' })
    .input(S.Struct({ nr: S.Number }))
    .output(S.Struct({ page: S.String }))
    .needsApproval()
    .define(({ input: { nr } }) => {
      ran.ask.push(nr);
      return pageFor(nr);
    });
  const fail = Tool.of({ name: 'fail', description: 'Fails' })
    .input(S.Struct({}))
    .output(S.String)
    .define(() => {
      throw new Error('out of order');
    });

  const answer = (isDeclined: boolean): Exclude<ScriptedTurn, string> => {
    if (random() < 0.05) return { text: 'Well', error: new Error('model is down') };
    const broken: ModelFinishReason | undefined = random() < 0.08 ? 'length' : undefined;
    const finishReason = isDeclined ? 'content-filter' : broken;
    if (random() < 0.4) {
      return { reasoning: 'Hm.', text: pick(['Done.', '', 'x'.repeat(300)]), finishReason };
    }
    const toolCalls = Array.from({ length: pick([1, 1, 2, 3]) }, (_, index) => {
      calls += 1;
      const nr = finishReason === undefined ? calls : -calls;
      const call = pick<{ toolName: string; input: unknown }>([
        { toolName: 'read', input: { nr, length: Math.floor(random() * 3_000) } },
        { toolName: 'read', input: { nr, length: 'long' } },
        { toolName: 'fail', input: {} },
        { toolName: 'functions.read', input: { nr, length: 1 } },
        { toolName: 'ask', input: { nr } },
      ]);
      return { toolCallId: `functions.${call.toolName}:${index}`, ...call };
    });
    return { text: pick(['Let me see.', '']), toolCalls, finishReason };
  };
  /** By the count of half of the providers, a text takes more tokens than we think. */
  const usageOf = (request: ModelRequest) =>
    seed % 4 < 2
      ? { usage: { inputTokens: Math.ceil(sizeOf(request) * 1.3), outputTokens: 9 } }
      : {};
  const model: ChatModel = {
    id: 'scripted',
    async *stream(request, callOptions) {
      const one: Asked = { request };
      asked.push(one);
      if (interruption && interruption.after-- === 0) interruption.send();
      const messages = JSON.stringify(request.messages);
      if (messages.split('"type":"file"').length - 1 > MOST_PICTURES) {
        one.refused = 'too many pictures';
        throw Object.assign(new Error('400 too many pictures'), { status: 400 });
      }
      const isDeclined = messages.includes(FORBIDDEN);
      if (isDeclined && random() < 0.5) {
        throw Object.assign(new Error('filtered'), { status: 400, code: 'content_filter' });
      }
      const strict = strictModel([{ ...usageOf(request), ...answer(isDeclined) }], thoughts);
      try {
        for await (const part of strict.stream(request, callOptions)) {
          if (part.type === 'finish') one.isAnswered = true;
          yield part;
        }
      } finally {
        const [refused] = strict.refused;
        if (refused !== undefined) one.refused = refused;
      }
    },
  };
  const support = LoopAgent.of('support', {
    model,
    tools: [read, fail, ask],
    system: 'Be kind.',
    maxSteps: 6,
    contextTokens,
    summaryModel: {
      id: 'small',
      stream: (request) =>
        strictModel([hasSummaries || random() < 0.7 ? 'Short.' : '']).stream(request),
    },
    retry: { attempts: 1 },
  });
  const chat = await open(LoopAgent.network(support));

  for (let n = 1; n <= 25; n++) {
    const waiting = chat
      .messages()
      .flatMap(({ parts }) => [...parts])
      .flatMap((part) =>
        part.type === 'tool-call' && part.state === 'awaiting-approval' ? [part] : [],
      );
    const says = () => {
      const text = `Message ${n}. ${'y'.repeat(Math.floor(random() * 400))}`;
      if (!isRough) return UserMessage.make({ text });
      return UserMessage.make({
        text: random() < 0.15 ? `${text} ${FORBIDDEN}` : text,
        ...(random() < 0.4 ? { files: [PICTURE] } : {}),
      });
    };
    const decides = () => {
      const { toolCallId, input } = pick(waiting);
      const approved = random() < 0.7;
      if (approved) allowed.push((input as { nr: number }).nr);
      return ApprovalDecided.make({ toolCallId, approved });
    };
    const start = (event: Parameters<typeof chat.start>[0]) => {
      const isForbidden = JSON.stringify(event.payload).includes(FORBIDDEN);
      const { ended, cancel } = chat.start(event);
      return { cancel, ended: ended.then((run) => ({ ...run, isForbidden })) };
    };
    const isDecision = waiting.length > 0 && random() < 0.8;
    const round = [start(isDecision ? decides() : says())];
    if (isRough && random() < 0.2) {
      const event = says();
      interruption = { after: pick([0, 0, 1, 2]), send: () => round.push(start(event)) };
    }
    if (random() < 0.1) await round[0]?.cancel();
    await round[0]?.ended;
    interruption = undefined;
    rounds.push(await Promise.all(round.map(({ ended }) => ended)));
  }
  // The same live and loaded again: `messages` checks that.
  chat.messages();
  // Whoever waits for a run gets an answer, or is asked.
  for (const run of rounds.flat()) {
    if (run.outcome.status !== 'completed') continue;
    expect([...run.of(AssistantMessage), ...run.of(ApprovalRequested)]).toHaveLength(1);
  }

  // A call runs once at most, none that may be half of one, and none that needs a yes without it.
  const all = [...ran.read, ...ran.ask];
  expect(all.filter((nr) => nr < 0)).toEqual([]);
  expect(new Set(all).size).toBe(all.length);
  expect(ran.ask.filter((nr) => !allowed.includes(nr))).toEqual([]);
  // Each result is that of its call, although the ids of the provider start anew in every answer.
  for (const { nr, output, isError } of asked.flatMap(({ request }) => resultsIn(request))) {
    if (!isError) expect(JSON.stringify(output)).toContain(`This is for call ${nr}:`);
  }
  return { asked, rounds };
}

const sizeOf = ({ system, tools, messages }: ModelRequest): number =>
  approxTokenCount([system, tools, messages]);

/** The results in a request, each with the number that its call was made with. */
function resultsIn({ messages }: ModelRequest) {
  const numbers = new Map<string, number | undefined>();
  return messages.flatMap(({ content }) => {
    if (typeof content === 'string') return [];
    return content.flatMap((part) => {
      if (part.type === 'tool-call') {
        numbers.set(part.toolCallId, (part.input as { nr?: number } | undefined)?.nr);
      }
      return part.type === 'tool-result' ? [{ ...part, nr: numbers.get(part.toolCallId) }] : [];
    });
  });
}

/** The texts, calls and results of a request, one after the other. */
const partsOf = ({ system, tools, messages }: ModelRequest): string[] => [
  JSON.stringify([system, tools]),
  ...messages.flatMap(({ role, content }) =>
    (typeof content === 'string' ? [{ type: 'text', text: content }] : content)
      .filter((part) => part.type !== 'reasoning')
      .map((part) => JSON.stringify([role, part])),
  ),
];

const isStartOf = (before: string[], now: string[]): boolean =>
  before.every((part, index) => part === now[index]);

const hasThoughts = ({ messages }: ModelRequest): boolean =>
  JSON.stringify(messages).includes('"type":"reasoning"');

describe('any chat of a loop agent', () => {
  test('goes on, fits, and its requests start alike from one large cut to the next', async () => {
    const BUDGET = 2_000;
    let cuts = 0;
    let steps = 0;
    let refusals = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const hasSummaries = seed % 2 === 0;
      const { asked, rounds } = await randomChat({ seed, contextTokens: BUDGET, hasSummaries });
      expectOnlyFailures(rounds, 'model is down');
      const shortest = new Map<number | undefined, number>();
      const gone = new Set<number | undefined>();
      asked.forEach(({ request, refused }, index) => {
        const size = sizeOf(request);
        const before = asked[index - 1];
        // Without a summary only this request is cut. The next one has it all again if that fits.
        const isCut =
          hasSummaries &&
          before !== undefined &&
          !isStartOf(partsOf(before.request), partsOf(request));
        if (hasSummaries) steps += 1;
        if (isCut) cuts += 1;
        // A cut makes room for more than the next step. Our count is off by the commas.
        const mostTokens = BUDGET * (isCut ? 0.85 : 1.01);
        expect({ seed, index, isCut, size: size <= mostTokens || size }).toEqual({
          seed,
          index,
          isCut,
          size: true,
        });

        // What was shortened stays short, and what was left out never comes back.
        const results = resultsIn(request).filter(({ nr }) => nr !== undefined);
        for (const { nr, output } of hasSummaries ? results : []) {
          const { length } = JSON.stringify(output);
          expect(gone).not.toContain(nr);
          expect(length).toBeLessThanOrEqual(shortest.get(nr) ?? Number.POSITIVE_INFINITY);
          shortest.set(nr, length);
        }
        const now = new Set(results.map(({ nr }) => nr));
        for (const nr of shortest.keys()) if (!now.has(nr)) gone.add(nr);

        // A cut in the middle of a turn keeps the last thought, which some models need. The others
        // refuse it once, and never again.
        if (refused === undefined) return;
        refusals += 1;
        expect(refused).toMatch(/^[12] thinking blocks are bound to a different conversation$/);
        if (hasSummaries) expect(isCut || !before?.isAnswered).toBe(true);
        const next = asked[index + 1];
        expect(next?.refused).toBeUndefined();
        expect(next && partsOf(next.request)).toEqual(partsOf(request));
        expect(next && hasThoughts(next.request)).toBe(false);
      });
    }
    expect(cuts).toBeGreaterThan(20);
    expect(cuts).toBeLessThan(steps / 5);
    expect(refusals).toBeGreaterThan(20);
  }, 60_000);

  test('goes on, whatever the provider refuses', async () => {
    const count = { pictures: 0, thoughts: 0, declined: 0 };
    for (let seed = 1; seed <= 40; seed++) {
      const { asked, rounds } = await randomChat({
        seed,
        contextTokens: 6_000,
        hasSummaries: seed % 3 !== 0,
        isRough: true,
        thoughts: seed % 2 === 0 ? 'checks' : 'needs',
      });
      expectOnlyFailures(rounds, 'model is down');
      for (const { refused } of asked) {
        if (refused === undefined) continue;
        if (refused === 'too many pictures') count.pictures += 1;
        else count.thoughts += 1;
        // A model that needs its last thought always has it.
        if (seed % 2 === 1) expect(refused).toBe('too many pictures');
        else expect(refused).toMatch(/too many pictures|bound to a different conversation/);
      }

      /** Whether the model has yet to say no to something. */
      let isForbidden = false;
      for (const round of rounds) {
        const forbidden = round.map((run) => run.isForbidden);
        const declined = round.map((run) =>
          run.of(AssistantMessage).some(({ stopped }) => stopped === 'content-filter'),
        );
        isForbidden ||= forbidden.includes(true);
        if (!isForbidden) expect(declined).not.toContain(true);
        // With the message it declined goes all before it that nobody answered.
        if (declined.includes(true)) {
          count.declined += 1;
          isForbidden = forbidden.lastIndexOf(true) > declined.lastIndexOf(true);
        }
      }
    }
    for (const times of Object.values(count)) expect(times).toBeGreaterThan(20);
  }, 60_000);
});

/** The runs that failed did so because of `message`. */
function expectOnlyFailures(rounds: ReadonlyArray<ReadonlyArray<ChatRun>>, message: string): void {
  for (const { outcome } of rounds.flat()) {
    if (outcome.status === 'failed') expect(outcome.error).toHaveProperty('message', message);
  }
}
