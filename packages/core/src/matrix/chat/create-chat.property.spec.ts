// @vitest-environment node
/**
 * Pages of one chat with everything that can happen to them: requests and answers that get lost or
 * never come, lines that are cut at any byte or go silent, servers that refuse, restart or have too
 * much to do, stops, decisions, closed and hidden pages, reloads, a login that expires, and runs that
 * the server begins itself. Some of the pages follow the whole chat (`follow: true`), some do not.
 *
 * Whatever happened, a page claims nothing that is not so (`check`). In the end those that follow the
 * chat show what the server has, and the others once the user comes back to them. Fixed seeds of a
 * fixed generator, and a clock that the test moves.
 *
 * What is sent while a run goes on waits for its turn, steers that run, interrupts it or is refused.
 * Only what its user has stopped before its turn is gone from the chat, and what waited in a server
 * that has stopped, when its page was gone, too.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import type { RunPlace } from '../agent-network/run-places.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { ChatError } from './chat-error.js';
import type { ChatMessage } from './chat-message.js';
import type { ChatSnapshot } from './create-chat.js';
import { isRunEnd } from './page-events.js';
import { generator } from './random-history.spec-helper.js';
import { refunds } from './support-chat.spec-helper.js';
import {
  answeredWith,
  answerLate,
  answerLost,
  answerStuck,
  answers,
  answersPage,
  cutAfter,
  lostOnTheWay,
  noAnswer,
  silentAfter,
  slow,
  testPages,
} from './test-page.spec-helper.js';

const open = testPages(afterEach);

const SEEDS = 100;
/** Each has a quarter of the seeds. */
const POLICIES = ['interrupt', 'queue', 'steer', 'reject'] as const;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** A user who sent something, or pressed stop, knows by then what came of it. */
const PATIENCE = 5 * MINUTE;
/** How long an answer may take. */
const LONGEST = 9 * MINUTE;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  const { addEventListener, dispatchEvent } = EventTarget.prototype;
  vi.stubGlobal('addEventListener', addEventListener.bind(window));
  vi.stubGlobal('dispatchEvent', dispatchEvent.bind(window));
  vi.stubGlobal('document', { visibilityState: 'visible' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const isSettled = ({ status }: ChatSnapshot) => status !== 'loading' && status !== 'running';

const awaited = ({ messages }: ChatSnapshot): string[] =>
  messages.flatMap(({ parts }) =>
    parts.flatMap((part) =>
      part.type === 'tool-call' && part.state === 'awaiting-approval' ? [part.toolCallId] : [],
    ),
  );

/** Whether it is the message with this text. */
const isBy = ({ parts: [part] }: ChatMessage, text: string): boolean =>
  part?.type === 'text' && part.text === text;

const textsOf = ({ messages }: Pick<ChatSnapshot, 'messages'>): string[] =>
  messages.flatMap(({ role, parts: [part] }) =>
    role === 'user' && part?.type === 'text' ? [part.text] : [],
  );

/** The runs of the chat that have not ended yet. */
async function openRuns(app: RunningNetwork): Promise<string[]> {
  const { events } = await app.history({ contextId: '42' }).context();
  const ended = new Set(events.filter(isRunEnd).map(({ meta }) => meta.runId));
  return events.map(({ meta }) => meta.runId).filter((runId) => !ended.has(runId));
}

/** What a page has been asked to do, and what became of it. */
type Asked = {
  readonly what: 'send' | 'decide' | 'stop';
  /** Of a message, its text. */
  readonly text?: string;
  readonly at: number;
  /** How many messages and decisions the page had taken by then. */
  readonly count: number;
  outcome: 'open' | 'done' | 'failed';
  error?: ChatError;
};

type Server = Awaited<ReturnType<typeof open>> & {
  readonly whenBusy: (typeof POLICIES)[number];
  /** Whether a message has come to the server. */
  readonly isKnown: (text: string) => boolean;
  /** Whether a message had to wait, and never came to its turn. */
  readonly isGone: (text: string) => boolean;
  /** Whether a message became part of the run that went on. */
  readonly isTaken: (text: string) => boolean;
  /** Whether a server has said that it has a message, before the chat had it. */
  readonly isAnnounced: (text: string) => boolean;
};

/** The places that the runs of messages got, by their texts, and whether another run has them. */
type Places = Map<string, Array<{ place: RunPlace; isTaken: () => boolean }>>;

/** Notes the places of a server in `byText`. */
function notePlaces({ network }: Pick<Server, 'network'>, byText: Places): void {
  const places = network.getRunPlaces();
  const { claim } = places;
  vi.spyOn(places, 'claim').mockImplementation((request) => {
    const place = claim(request);
    const { text } = request.event.payload as { text?: string };
    if (text !== undefined) {
      const isTaken = () => request.steerer?.isTaken() ?? false;
      byText.set(text, [...(byText.get(text) ?? []), { place, isTaken }]);
    }
    return place;
  });
}

/** A page, with a notebook of all that it was asked, has shown and has sent. */
function watchedPage(
  { line, openPage, isTaken, isAnnounced, whenBusy, ...server }: Server,
  problems: string[],
  name: string,
  follow: boolean,
) {
  const asked: Asked[] = [];
  const posted: Array<{ readonly body: string; readonly at: number }> = [];
  const shown: Array<{ snapshot: ChatSnapshot; count: number; isClosed: boolean }> = [];
  let count = 0;
  let isClosed = false;
  let stoppedAt = Number.NEGATIVE_INFINITY;
  /** What the user has stopped, or had sent when the page was left: whether the server had it. */
  const given = new Map<string, boolean>();
  /** Of these, what the server did not begin. A copy of the request that is late may still do that. */
  const gone = new Set<string>();

  const page = openPage({
    follow,
    fetch: (url, init) => {
      if (init.method === 'POST' && init.body) {
        posted.push({ body: String(init.body), at: Date.now() });
      }
      return line.fetch(url, init);
    },
  });
  const { chat } = page;
  const note = () => shown.push({ snapshot: chat.getSnapshot(), count, isClosed });
  let leave = chat.subscribe(note);

  const ask = (what: Asked['what'], done: Promise<void>, text?: string): Asked => {
    const entry: Asked = { what, text, at: Date.now(), count, outcome: 'open' };
    asked.push(entry);
    done.then(
      () => {
        entry.outcome = 'done';
      },
      (error: ChatError) => {
        Object.assign(entry, { outcome: 'failed', error, count });
      },
    );
    return entry;
  };
  const texts = () => asked.flatMap(({ text }) => (text === undefined ? [] : [text]));
  const giveUp = () => {
    for (const text of texts()) given.set(text, given.get(text) ?? server.isKnown(text));
  };
  const isGone = (text: string) => {
    const isLost = given.get(text) === false || (given.has(text) && server.isGone(text));
    if (isLost) gone.add(text);
    return gone.has(text);
  };

  /** What has to hold at every moment. Called when nothing is in the middle of happening. */
  const check = (): void => {
    const found = (what: string) => problems.push(`${name}, ${Date.now()}: ${what}`);
    note();
    let before: ChatSnapshot | undefined;
    for (const { snapshot, count: known, isClosed: wasClosed } of shown.splice(0)) {
      const { messages, status, error } = snapshot;
      const visible = textsOf(snapshot);
      const ids = messages.map(({ id }) => id);
      if (new Set(ids).size < ids.length) found(`an id twice: ${ids.join()}`);
      const isTwice = (text: string) => visible.filter((it) => it === text).length > 1;
      const waits = (text: string) =>
        messages.some((it) => it.role === 'user' && it.isWaiting && isBy(it, text));
      // The run that took it gives it another id. The page is told that in the answer to it.
      const isUnknown = (text: string) => isTaken(text) && (status === 'running' || waits(text));
      for (const text of new Set(visible.filter(isTwice))) {
        if (!isUnknown(text)) found(`a message twice: "${text}"`);
      }
      for (const { text, outcome, count: number } of asked) {
        if (text === undefined || outcome === 'failed' || number > known) continue;
        if (!visible.includes(text) && !isGone(text))
          found(`"${text}" (${outcome}) is not there, ${status}`);
      }
      if (status === 'failed' && !error) found('failed without an error');
      if (error?.message.includes('interrupted') && !texts().some(isGone)) {
        found('an answer that made way for another message is an error');
      }
      if (error && status !== 'failed') {
        // Of what the user did since: a stop that did not work, one of several decisions. Or of what
        // no server takes any more, after one that had it is gone. A stop may fail for several runs.
        const isOwn = asked.some(
          (it) =>
            it.count === known &&
            (it.error === error || (it.what === 'stop' && it.outcome === 'failed')),
        );
        if (!isOwn && !texts().some(waits)) found(`${status} with the error "${error.message}"`);
      }
      if (wasClosed && !isSettled(snapshot)) found(`${status} after it was closed`);
      const isSame = before?.error === error && JSON.stringify(before) === JSON.stringify(snapshot);
      if (isSame && before !== snapshot) found('a new snapshot that says the same');
      before = snapshot;
    }
    for (const { what, text, at, outcome, error } of asked) {
      // A page that reads an answer asks the chat only after that.
      const longest = text !== undefined && isAnnounced(text) ? PATIENCE + LONGEST : PATIENCE;
      if (outcome === 'open' && Date.now() - at > longest) {
        found(`${what} ${text ?? ''} after ${Date.now() - at} ms`);
      }
      const isPosted = posted.some(({ body }) => text !== undefined && body.includes(`"${text}"`));
      if (error?.kind === 'busy' && isPosted && whenBusy !== 'reject') {
        found(`"${text}" was posted, and is busy`);
      }
    }
  };

  return {
    ...page,
    name,
    follow,
    isGone,
    isClosed: () => isClosed,
    asked,
    check,
    send: () => {
      const text = `${name}: ${texts().length + 1}`;
      isClosed = false;
      const sent = chat.send(text);
      count += 1;
      ask('send', sent, text);
    },
    decide: (toolCallId: string, approved: boolean) => {
      isClosed = false;
      count += 1;
      ask('decide', chat.decide(toolCallId, approved));
    },
    stop: () => {
      const before = new Set(texts());
      giveUp();
      stoppedAt = Date.now();
      const from = posted.length;
      const stop = ask('stop', chat.stop());
      return () => {
        // What the user could not stop goes on.
        if (stop.outcome === 'failed') return;
        for (const { body, at } of posted.slice(from)) {
          const text = [...before].find((it) => body.includes(`"${it}"`));
          if (text) problems.push(`${name}, ${at}: "${text}" was sent after stop, ${stoppedAt}`);
        }
      };
    },
    close: () => {
      isClosed = true;
      chat.close();
    },
    reload: () => {
      isClosed = false;
      chat.reload();
    },
    leave: () => {
      giveUp();
      isClosed = true;
      leave();
      leave = () => {};
      page.leave();
    },
  };
}

async function randomPages(seed: number) {
  const random = generator(seed);
  const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
  // Of its own, so that the script does not depend on when the model is asked.
  const chance = generator(seed + 1_000);
  // How long a page waits before it tries again has some chance in it, too.
  vi.spyOn(Math, 'random').mockImplementation(generator(seed + 2_000));
  let calls = 0;
  const answer = (): ScriptedTurn => {
    const dice = chance();
    const text = [`${Math.floor(chance() * 1e6)}`, ' and ', 'more'];
    if (dice < 0.1) return { text, error: new Error('model is down') };
    // Time to do something while the model speaks: for some answers a lot of it.
    if (dice < 0.6) return { text, waitFor: sleep(chance() * 30) };
    if (dice < 0.65) return { text, waitFor: sleep(LONGEST - chance() * 3 * MINUTE) };
    const toolCalls = Array.from({ length: chance() < 0.5 ? 1 : 2 }, () => refunds(++calls));
    return { text, toolCalls };
  };
  const whenBusy = POLICIES[seed % POLICIES.length] as (typeof POLICIES)[number];
  const opened = await open(answer, { whenBusy }, undefined, 'support');
  const places: Places = new Map();
  notePlaces(opened, places);
  let { app } = opened;
  const isGone = (text: string) => {
    const all = places.get(text) ?? [];
    return (
      all.length > 0 &&
      all.every(({ place, isTaken }) => {
        return place.hasBegun() === false && !place.isWaiting() && !isTaken();
      })
    );
  };
  const isTaken = (text: string) => places.get(text)?.some((it) => it.isTaken()) ?? false;
  const isKnown = (text: string) => places.has(text);
  const announced: string[] = [];
  const isAnnounced = (text: string) => announced.some((body) => body.includes(`"${text}"`));
  const server: Server = { ...opened, whenBusy, isKnown, isGone, isTaken, isAnnounced };
  const { line } = server;
  const problems: string[] = [];
  let names = 0;
  const newPage = (follow: boolean) => {
    const name = `seed ${seed}, page ${++names}${follow ? ', follows' : ''}`;
    return watchedPage(server, problems, name, follow);
  };
  const pages = [newPage(true), newPage(false), newPage(seed % 8 < 4)];
  const all = [...pages];
  const stops: Array<() => void> = [];

  const troubles = () => [
    lostOnTheWay,
    answerLost,
    cutAfter(Math.floor(random() * 3000)),
    cutAfter(0),
    answers(502),
    answers(500),
    answers(429, {}, { 'retry-after': '3' }),
    noAnswer,
    answerStuck,
    silentAfter(Math.floor(random() * 3000)),
    silentAfter(0),
    slow(random() * 20 * SECOND),
    answerLate(random() * 5 * SECOND),
    answeredWith(random() < 0.5 ? 500 : 520),
    answersPage,
    // The server has only just begun the run that was sent, or the one that replaces it does.
    async (request: Request, handler: (request: Request) => Promise<Response>) => {
      if (request.method !== 'POST' || request.headers.has('last-event-id'))
        return handler(request);
      announced.push(await request.clone().text());
      setTimeout(async () => (await line.server(request)).body?.cancel(), 2 * SECOND);
      return Response.json({ error: 'run_id_in_use' }, { status: 409 });
    },
  ];

  let begun = 0;
  let isDeploying = false;
  const refunded = [opened.refunded];
  const look = (visibilityState: string) => {
    vi.stubGlobal('document', { visibilityState });
    globalThis.dispatchEvent(new Event('visibilitychange'));
  };
  const act = {
    send: () => pick(pages).send(),
    decide: () => {
      const page = pick(pages);
      for (const id of awaited(page.chat.getSnapshot())) {
        if (random() < 0.8) page.decide(id, random() < 0.5);
      }
    },
    stop: () => stops.push(pick(pages).stop()),
    cut: () => line.cut(),
    lose: () => line.next(pick(['GET', 'POST', 'POST', 'POST', 'DELETE']), pick(troubles())),
    // The message has arrived, and what the page asks then goes wrong.
    loseTwice: () => {
      line.next('POST', pick([answerLost, answerStuck, cutAfter(0)]));
      line.next('GET', pick(troubles()));
    },
    expire: () => line.next(pick(['GET', 'POST', 'DELETE']), answers(401)),
    outage: () => {
      line.down();
      setTimeout(line.up, random() * 100 * SECOND);
    },
    reloadPage: () => {
      const [old] = pages.splice(Math.floor(random() * pages.length), 1);
      old?.leave();
      const page = newPage(old?.follow ?? false);
      pages.push(page);
      all.push(page);
    },
    begin: () => {
      const text = `server: ${++begun}`;
      const event = { name: 'chat.user-message', payload: { text } };
      app.start(event, { contextId: '42', whenBusy: 'queue' }).catch(() => {});
    },
    hide: () => {
      look('hidden');
      setTimeout(() => look('visible'), random() * 100 * SECOND);
    },
    deploy: async () => {
      if (isDeploying) return;
      isDeploying = true;
      const next = await opened.restart(answer);
      notePlaces(next, places);
      refunded.push(next.refunded);
      app = next.app;
      isDeploying = false;
    },
    close: () => pick(pages).close(),
    reload: () => pick(pages).reload(),
    comeBack: () => globalThis.dispatchEvent(new Event('focus')),
  };
  const actions = [
    ...Array(6).fill(act.send),
    ...Array(4).fill(act.decide),
    ...Array(4).fill(act.lose),
    ...Array(2).fill(act.stop),
    ...Array(2).fill(act.comeBack),
    ...Array(2).fill(act.begin),
    ...Object.values(act),
  ] as Array<() => void>;

  const check = () => {
    for (const page of all) page.check();
  };
  const pass = async (millis: number) => {
    await vi.advanceTimersByTimeAsync(millis);
    check();
  };
  const until = async (is: () => boolean | Promise<boolean>, what: string) => {
    for (let waited = 0; !(await is()); waited += SECOND) {
      if (waited > 60 * MINUTE) {
        problems.push(`seed ${seed}: ${what} after ${waited} ms`);
        return;
      }
      await pass(SECOND);
    }
  };

  /** Compares what the pages show with what a new one is told. */
  const compare = async (those: typeof pages, when: string) => {
    const fresh = newPage(false);
    await until(() => isSettled(fresh.chat.getSnapshot()), 'a new page loads');
    const { messages } = fresh.chat.getSnapshot();
    fresh.leave();
    await pass(0);
    for (const { chat, name } of those) {
      const it = chat.getSnapshot();
      if (JSON.stringify(it.messages) !== JSON.stringify(messages)) {
        const has = textsOf({ messages });
        problems.push(`${name} shows ${textsOf(it).join()} ${when}, the server has ${has}`);
        expect.soft(it.messages, name).toEqual(messages);
      }
    }
    return messages;
  };

  for (let step = 0; step < 40; step += 1) {
    pick(actions)();
    await pass(random() < 0.85 ? random() * 25 : random() * 40 * SECOND);
  }

  // All is quiet again.
  await until(() => !isDeploying, 'the server starts');
  line.clear();
  line.up();
  look('visible');
  await pass(2 * MINUTE);
  await until(async () => (await openRuns(app)).length === 0, 'runs go on');
  await until(() => all.every(({ chat }) => isSettled(chat.getSnapshot())), 'a page goes on');
  for (const nothingWasSent of stops) nothingWasSent();
  // Not one whose login has expired: that waits for its user.
  const isAlive = ({ chat, isClosed }: (typeof pages)[number]) =>
    !isClosed() && chat.getSnapshot().error?.kind !== 'refused';
  await compare(
    pages.filter((page) => page.follow && isAlive(page)),
    'by itself',
  );
  // The user looks at each page, and once more: one that was closed may have had something to send.
  for (const page of pages) if (page.isClosed()) page.reload();
  for (const _ of ['first', 'then']) {
    act.comeBack();
    await pass(MINUTE);
    await until(() => pages.every(({ chat }) => isSettled(chat.getSnapshot())), 'a page loads');
  }
  const messages = await compare(pages, 'when the user comes back');
  const arrived = textsOf({ messages });
  // What was given back may have arrived all the same, but nothing arrives twice.
  if (new Set(arrived).size < arrived.length) problems.push(`seed ${seed}: ${arrived} twice`);
  const outcomes = all.flatMap(({ asked }) => asked);
  for (const page of all) {
    for (const { what, text, outcome } of page.asked) {
      if (outcome === 'open') problems.push(`seed ${seed}: ${what} ${text ?? ''} is still open`);
      if (text === undefined || outcome !== 'done' || arrived.includes(text)) continue;
      if (!page.isGone(text)) problems.push(`seed ${seed}: "${text}" has not arrived`);
    }
  }
  const paid = refunded.flat();
  if (new Set(paid).size < paid.length) problems.push(`seed ${seed}: refunded ${paid}`);
  for (const page of all) page.leave();
  await pass(0);
  const gone = [...places.keys()].filter(isGone);
  return { problems, outcomes, arrived, gone };
}

describe('pages of one chat', () => {
  test('claim nothing that is not so, and show what the server has, whatever happened', async () => {
    const problems: string[] = [];
    const outcomes: Asked[] = [];
    let messages = 0;
    let gone = 0;
    for (let seed = 0; seed < SEEDS; seed += 1) {
      const chat = await randomPages(seed);
      problems.push(...chat.problems);
      outcomes.push(...chat.outcomes);
      messages += chat.arrived.length;
      gone += chat.gone.length;
    }
    expect(problems).toEqual([]);

    // The pages have seen what they are here for.
    const count = (is: (it: Asked) => unknown) => outcomes.filter(is).length;
    expect(messages).toBeGreaterThan(3 * SEEDS);
    expect(gone).toBeGreaterThan(5);
    expect(count(({ error }) => error?.kind === 'disconnected')).toBeGreaterThan(5);
    expect(count(({ error }) => error?.kind === 'refused')).toBeGreaterThan(5);
    expect(count(({ what, outcome }) => what === 'stop' && outcome === 'done')).toBeGreaterThan(50);
    // Some seconds, but a busy machine takes much longer.
  }, 180_000);
});
