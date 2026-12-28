/**
 * Whole chats in which the user writes and decides at every moment, also while the agent is at work
 * (`whenBusy: 'steer'`): before it asks the model, while that writes, while tools run, in the
 * instant the turn ends, while an approval is open, two at once. Fixed seeds of a fixed generator;
 * how the moments fall is up to the machine.
 */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { generator } from '../chat/random-history.spec-helper.js';
import { gate } from '../chat/support-chat.spec-helper.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { type ChatRun, chats } from './open-chat.spec-helper.js';
import { strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);

/** When the user does something while the agent is at work. */
const MOMENTS = ['at once', 'streaming', 'tool', 'end of an answer', 'stopped'] as const;
type Moment = (typeof MOMENTS)[number];

const turns = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
};
const ticks = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await Promise.resolve();
};

async function randomChat(seed: number, hasListener: boolean) {
  const [users, models] = [generator(seed), generator(seed * 7 + 3)];
  const upTo = (count: number): number => Math.floor(users() * (count + 1));
  const oneOf = <T>(items: ReadonlyArray<T>): T => items[upTo(items.length - 1)] as T;
  /** The `n`th one is answered with `Answer n.`. */
  const asked: ModelRequest[] = [];
  const sent: Array<Promise<ChatRun>> = [];
  const allowed = new Set<number>();
  const ran = { read: [] as number[], ask: [] as number[] };
  let messages = 0;
  let calls = 0;
  let isHealthy = false;
  /** What the user does at the next such moment. */
  let plan: { readonly at: Moment; after: number; readonly act: () => void } | undefined;
  const reach = (moment: Moment): void => {
    if (plan?.at !== moment || plan.after-- > 0) return;
    const { act } = plan;
    plan = undefined;
    act();
  };

  const nr = S.Struct({ nr: S.Number });
  const read = Tool.of({ name: 'read', description: 'Reads' })
    .input(nr)
    .output(S.String)
    .define(async ({ input }) => {
      ran.read.push(input.nr);
      reach('tool');
      await turns(input.nr % 3);
      if (input.nr % 7 === 0) throw new Error('out of order');
      return `page ${input.nr}`;
    });
  const ask = Tool.of({ name: 'ask', description: 'Asks first' })
    .input(nr)
    .output(S.String)
    .needsApproval()
    .define(({ input }) => {
      ran.ask.push(input.nr);
      return `done ${input.nr}`;
    });

  const answer = (): Exclude<ScriptedTurn, string> => {
    if (!isHealthy && models() < 0.06) return { text: 'Well', error: new Error('model is down') };
    const text = ['Answer', ` ${asked.length}.`];
    if (isHealthy || models() < 0.45) return { reasoning: 'Hm.', text };
    if (models() < 0.1) return { text, finishReason: 'length' };
    const toolCalls = Array.from({ length: 1 + Math.floor(models() * 3) }, () => {
      calls += 1;
      return {
        toolName: models() < 0.7 ? 'read' : 'ask',
        input: { nr: calls },
        toolCallId: `c${calls}`,
      };
    });
    return { reasoning: 'Hm.', text, toolCalls };
  };
  const refused: string[] = [];
  const model: ChatModel = {
    id: 'scripted',
    async *stream(request, options) {
      asked.push(JSON.parse(JSON.stringify(request)));
      const strict = strictModel([answer()], seed % 2 === 0 ? 'checks' : 'needs');
      const pause = Math.floor(models() * 3);
      try {
        for await (const part of strict.stream(request, options)) {
          reach('streaming');
          await turns(pause);
          if (part.type === 'finish') reach('end of an answer');
          yield part;
        }
      } finally {
        refused.push(...strict.refused);
      }
    },
  };
  const support = LoopAgent.of('support', { model, tools: [read, ask], maxSteps: 5, retry: false });
  const listener = Agent.of('listener')
    .listensTo([UserMessage])
    .logic(async () => {});
  const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
    // It has time for every message, so that is in the conversation before the loop agent takes it.
    if (hasListener) return void registerAgent(listener).subscribe(mainChannel);
    endsOn(AssistantMessage);
    endsOn(ApprovalRequested);
  });
  const chat = await open(network);

  const send = (event: Parameters<typeof chat.start>[0]) => {
    const one = chat.start(event, { whenBusy: 'steer' });
    sent.push(one.ended);
    return one;
  };
  const says = () => {
    messages += 1;
    return send(UserMessage.make({ text: `Message ${messages}.` }));
  };
  const awaiting = () =>
    chat
      .live()
      .flatMap(({ parts }) => [...parts])
      .flatMap((part) =>
        part.type === 'tool-call' && part.state === 'awaiting-approval' ? [part] : [],
      );
  const decides = () => {
    const open = awaiting();
    if (open.length === 0) return says();
    const { toolCallId, input } = oneOf(open);
    const approved = users() < 0.7;
    if (approved) allowed.add((input as { nr: number }).nr);
    return send(ApprovalDecided.make({ toolCallId, approved }));
  };

  for (let round = 0; round < 12; round++) {
    let current = says;
    if (awaiting().length > 0 && users() < 0.75) current = decides;
    const first = current();
    for (let more = upTo(3); more > 0; more--) {
      const done = gate();
      const [before, isTwo, isStop] = [upTo(6), users() < 0.25, users() < 0.12];
      const isDecision = users() < 0.3;
      const moment = oneOf(MOMENTS.slice(0, 4));
      const act = (): void => {
        void ticks(before)
          .then(() => (moment === 'end of an answer' ? turns(before % 3) : undefined))
          .then(() => {
            if (isStop) void first.cancel();
            else (isDecision ? decides : says)();
            if (isTwo) says();
            done.open();
          });
      };
      if (moment === 'at once') act();
      else plan = { at: moment, after: moment === 'streaming' ? upTo(5) : upTo(1), act };
      // The moment may never come.
      await Promise.race([done.opened, first.ended]);
      plan = undefined;
    }
    await Promise.all(sent);
  }
  // Whatever nobody has answered goes to the model with this one.
  isHealthy = true;
  await says().ended;
  await Promise.all(sent);
  await vi.waitFor(async () => {
    expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
    expect(network.getRunRegistry().size()).toBe(0);
  });
  const runs = [...new Set(await Promise.all(sent))];
  return { chat, runs, asked, refused, ran, allowed, messages };
}

/** The messages of the user in a request, and those of them that the model is to answer. */
function readIn({ messages }: ModelRequest): { readonly all: number[]; readonly newest: number[] } {
  const numbers = messages.map(({ role, content }) =>
    role === 'user'
      ? [...JSON.stringify(content).matchAll(/Message (\d+)\./g)].map(([, nr]) => Number(nr))
      : [],
  );
  const last = messages.map(({ role }) => role !== 'user').lastIndexOf(true);
  return { all: numbers.flat(), newest: numbers.slice(last + 1).flat() };
}

const upTo = (count: number): number[] => Array.from({ length: count }, (_, i) => i + 1);

describe('a chat in which the user writes at any moment', () => {
  test.each([
    ['the agent is the only one that listens', false],
    ['another agent has time for each message', true],
  ])(
    'goes on with each message once, where %s',
    async (_, hasListener) => {
      const count = { steered: 0, unread: 0, refused: 0, decided: 0, failed: 0, cancelled: 0 };
      for (let seed = 1; seed <= 60; seed++) {
        const { chat, runs, asked, refused, ran, allowed, messages } = await randomChat(
          seed,
          hasListener,
        );
        expect({ seed, refused }).toEqual({ seed, refused: [] });
        for (const { outcome } of runs) {
          if (outcome.status === 'failed') {
            expect(outcome.error).toHaveProperty('message', 'model is down');
          }
        }

        // In the order the user wrote them, in the conversation and in every request.
        const { segments } = await chat.stored();
        const written = segments.flatMap(({ data }) =>
          data.kind === 'user' ? [Number(/\d+/.exec(data.text)?.[0])] : [],
        );
        const isGone = new Set(upTo(messages).filter((nr) => !written.includes(nr)));
        expect(written).toEqual(upTo(messages).filter((nr) => !isGone.has(nr)));
        // Stopped before anybody had read it.
        if (!runs.some(({ outcome }) => outcome.status === 'cancelled'))
          expect(isGone.size).toBe(0);
        /** Whether the answer to a request is in the conversation, as a whole. */
        const isStored = (index: number): boolean =>
          JSON.stringify(segments).includes(`Answer ${index + 1}.`);
        const reads = asked.map(readIn);
        for (const { all } of reads) {
          expect(all).toEqual(written.slice(0, all.length));
        }
        for (const nr of written) {
          const at = reads.flatMap(({ newest }, index) => (newest.includes(nr) ? [index] : []));
          const what = `seed ${seed}, message ${nr}, requests ${at}`;
          // With another listener it may be in a run that the user stops while the model speaks.
          const run = runs.find((it) =>
            it.of(UserMessage).some(({ text }) => text.includes(` ${nr}.`)),
          );
          if (hasListener && run?.outcome.status === 'cancelled' && at.length === 0) continue;
          expect(at.length, what).toBeGreaterThan(0);
          // Again only when no answer came of it, and until one does.
          expect(at, what).toEqual(at.map((_, index) => Number(at[0]) + index));
          expect(at.slice(0, -1).filter(isStored), what).toEqual([]);
        }

        // The same live and loaded again, and nobody is at work.
        const page = chat.messages();
        expect(JSON.stringify(page)).not.toMatch(/:"running"|"streaming"|isWaiting/);
        const shown = page.flatMap((message) =>
          message.role === 'user' ? [Number(/\d+/.exec(JSON.stringify(message.parts))?.[0])] : [],
        );
        expect(shown).toEqual(written);

        const all = [...ran.read, ...ran.ask];
        expect(new Set(all).size).toBe(all.length);
        expect(ran.ask.filter((nr) => !allowed.has(nr))).toEqual([]);

        for (const run of runs) {
          const steps = run.of(AssistantStep);
          count.steered += run.of(UserMessage).length > 1 ? 1 : 0;
          count.unread += steps.filter(({ unread }) => unread !== undefined).length;
          count.refused += run.of(ToolFinished).filter((result) => result.refused).length;
          count.decided += run.of(ApprovalDecided).length > 1 ? 1 : 0;
          count.failed += run.outcome.status === 'failed' ? 1 : 0;
          count.cancelled += run.outcome.status === 'cancelled' ? 1 : 0;
        }
      }
      for (const [what, times] of Object.entries(count)) expect(times, what).toBeGreaterThan(5);
    },
    120_000,
  );
});
