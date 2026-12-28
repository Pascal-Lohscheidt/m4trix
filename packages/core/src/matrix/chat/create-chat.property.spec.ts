// @vitest-environment node
/**
 * Pages of one chat with everything that can happen to them: requests and answers that get lost,
 * lines that are cut at any byte, stops, decisions, reloads, two tabs at the same time, a login that
 * expires. Whatever happened, the pages show what the server has, and what a user has sent is there
 * once. Fixed seeds of a fixed generator; only when something arrives is up to the timers.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { ChatSnapshot } from './create-chat.js';
import { isRunEnd } from './page-events.js';
import { generator } from './random-history.spec-helper.js';
import { refunds } from './support-chat.spec-helper.js';
import { answerLost, answers, cutAfter, lostOnTheWay, testPages } from './test-page.spec-helper.js';

const open = testPages(afterEach);
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const isSettled = ({ status }: ChatSnapshot) => status !== 'loading' && status !== 'running';

const awaited = ({ messages }: ChatSnapshot): string[] =>
  messages.flatMap(({ parts }) =>
    parts.flatMap((part) =>
      part.type === 'tool-call' && part.state === 'awaiting-approval' ? [part.toolCallId] : [],
    ),
  );

/** The runs of the chat that have not ended yet. */
async function openRuns(app: RunningNetwork): Promise<string[]> {
  const { events } = await app.history({ contextId: '42' }).context();
  const ended = new Set(events.filter(isRunEnd).map(({ meta }) => meta.runId));
  return events.map(({ meta }) => meta.runId).filter((runId) => !ended.has(runId));
}

async function randomPages(seed: number) {
  const random = generator(seed);
  const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
  // Of its own, so that the script does not depend on when the model is asked.
  const chance = generator(seed + 1_000);
  let calls = 0;
  const answer = (): ScriptedTurn => {
    const dice = chance();
    const text = [`${Math.floor(chance() * 1e6)}`, ' and ', 'more'];
    if (dice < 0.1) return { text, error: new Error('model is down') };
    // Time to do something while the model speaks.
    if (dice < 0.6) return { text, waitFor: sleep(chance() * 30) };
    const toolCalls = Array.from({ length: chance() < 0.5 ? 1 : 2 }, () => refunds(++calls));
    return { text, toolCalls };
  };
  const server = await open(answer);
  const { line } = server;
  const pages = [server.openPage(), server.openPage()];
  const sent = new Map<string, 'on its way' | 'arrived' | 'given back'>();
  const problems: string[] = [];

  const act = {
    send: () => {
      const { chat } = pick(pages);
      const text = `message ${sent.size + 1}`;
      try {
        const arrives = chat.send(text);
        sent.set(text, 'on its way');
        arrives.then(
          () => sent.set(text, 'arrived'),
          () => sent.set(text, 'given back'),
        );
      } catch (error) {
        expect(error).toMatchObject({ kind: 'busy' });
      }
    },
    decide: () => {
      const { chat } = pick(pages);
      for (const id of awaited(chat.getSnapshot())) {
        if (random() < 0.8) chat.decide(id, random() < 0.5);
      }
    },
    stop: () => void pick(pages).chat.stop(),
    cut: () => line.cut(),
    lose: () =>
      line.next(
        pick(['GET', 'POST', 'POST', 'POST', 'DELETE']),
        pick([lostOnTheWay, answerLost, cutAfter(Math.floor(random() * 3000)), answers(502)]),
      ),
    expire: () => line.next(pick(['GET', 'POST']), answers(401)),
    reloadPage: () => {
      const [old] = pages.splice(Math.floor(random() * 2), 1);
      old?.leave();
      pages.push(server.openPage());
    },
    look: () => pick(pages).chat.reload(),
  };
  const actions = [
    ...Array(6).fill(act.send),
    ...Array(4).fill(act.decide),
    ...Array(3).fill(act.lose),
    ...Object.values(act),
  ] as Array<() => void>;

  for (let step = 0; step < 40; step += 1) {
    pick(actions)();
    await sleep(random() * 25);
    for (const { chat } of pages) {
      const ids = chat.getSnapshot().messages.map(({ id }) => id);
      if (new Set(ids).size < ids.length) problems.push(`step ${step}: ${ids.join()}`);
    }
  }

  // All is quiet again, and the user looks at each page. Messages from two pages at once are two
  // runs side by side: a page that is loaded follows the one that spoke last, not both.
  line.clear();
  for (const page of pages) await page.until(isSettled);
  await vi.waitFor(async () => expect(await openRuns(server.app)).toEqual([]), 10_000);
  for (const { chat, until } of pages) {
    chat.reload();
    await until(isSettled);
  }
  return { ...server, pages, sent, problems };
}

describe('pages of one chat', () => {
  test('show what the server has, whatever happened', async () => {
    const seeds = Array.from({ length: 30 }, (_, seed) => seed);
    const chats = await Promise.all(seeds.map(randomPages));
    let messages = 0;

    for (const [seed, { pages, sent, problems, refunded, openPage }] of chats.entries()) {
      const where = `seed ${seed}`;
      expect(problems, where).toEqual([]);
      const fresh = await openPage().until(isSettled);
      for (const { chat } of pages) {
        expect(chat.getSnapshot().messages, where).toEqual(fresh.messages);
      }
      const texts = fresh.messages.flatMap(({ role, parts: [part] }) =>
        role === 'user' && part?.type === 'text' ? [part.text] : [],
      );
      expect(new Set(texts).size, where).toBe(texts.length);
      // What was given back may have arrived all the same, but nothing arrives twice.
      for (const [text, outcome] of sent) {
        expect(outcome, where).not.toBe('on its way');
        if (outcome === 'arrived') expect(texts, where).toContain(text);
      }
      expect(new Set(refunded).size, where).toBe(refunded.length);
      messages += texts.length;
    }
    expect(messages).toBeGreaterThan(100);
  }, 60_000);
});
