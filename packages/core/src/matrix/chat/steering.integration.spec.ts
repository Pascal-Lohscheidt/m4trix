// @vitest-environment node
/**
 * A chat in which the agent reads what the user writes while it is at work (`whenBusy: 'steer'`):
 * a `LoopAgent`, alone or next to another agent that listens to the user, and one that is written by
 * hand, with a model that it asks in a loop.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { storeKeyOf } from '../agent-network/history.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import type { ModelMessage } from '../model/chat-model.js';
import { completeModel } from '../model/complete.js';
import { chatEndpoint } from './chat-endpoint.js';
import type { ChatMessage } from './chat-message.js';
import { type Chat, createChat } from './create-chat.js';
import { AssistantMessage, AssistantStep, TextDelta, UserMessage } from './events.js';
import { gate, saidIn } from './support-chat.spec-helper.js';
import { answerLost, lines, network as lineTo } from './test-page.spec-helper.js';

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const KINDS = ['a LoopAgent', 'a LoopAgent next to another agent', 'an agent written by hand'];

/** A chat with an agent that asks its model again as long as the user has written something new. */
async function open(kind: string, store?: AgentNetworkStore) {
  const gates = new Map<string, ReturnType<typeof gate>>();
  const gateOf = (text: string) => {
    const known = gates.get(text) ?? gate();
    gates.set(text, known);
    return known;
  };
  const model = scriptedModel((request) => {
    const text = saidIn(request);
    return { text: `re: ${text}`, waitFor: gateOf(text).opened };
  });
  const byHand = Agent.of('assistant')
    .listensTo([UserMessage])
    .emits([TextDelta, AssistantStep, AssistantMessage])
    .logic(async ({ triggerEvent, inbox, emit, signal }) => {
      const messages: ModelMessage[] = [{ role: 'user', content: triggerEvent.payload.text }];
      for (;;) {
        const messageId = crypto.randomUUID();
        const { message, text } = await completeModel(
          model,
          { messages },
          { signal, onText: (delta) => emit(TextDelta.make({ messageId, text: delta })) },
        );
        if (!inbox.has([UserMessage])) {
          return emit(AssistantMessage.make({ messageId, message, text }));
        }
        emit(AssistantStep.make({ messageId, message }));
        messages.push(message);
        for (const { payload } of inbox.take([UserMessage])) {
          messages.push({ role: 'user', content: payload.text });
        }
      }
    });
  const assistant = kind.includes('LoopAgent') ? LoopAgent.of('assistant', { model }) : byHand;
  /** It has time for every message, such as one that makes a title of the first one. */
  const other = Agent.of('other')
    .listensTo([UserMessage])
    .logic(async () => {});
  const start = async () => {
    const network = AgentNetwork.setup(
      ({ mainChannel, proxy, registerAgent, endsOn }) => {
        mainChannel.proxy(proxy.sse());
        registerAgent(assistant).subscribe(mainChannel).publishTo(mainChannel);
        if (kind.includes('another')) registerAgent(other).subscribe(mainChannel);
        endsOn(AssistantMessage);
      },
      { name: 'chat', ...(store && { store, lease: '500 millis' }) },
    );
    const app: RunningNetwork = await network.start();
    closers.push(() => app.stop());
    return { app, network, fetch: chatEndpoint(app, { whenBusy: 'steer' }).fetch };
  };
  const { app, network, fetch } = await start();
  const line = lineTo(fetch);
  const openPage = () => {
    const chat: Chat = createChat({ url: '/api/chat?chat=42', fetch: line.fetch });
    closers.unshift(() => chat.close());
    // It loads once somebody looks.
    chat.subscribe(() => {});
    const shown = () => {
      const { messages } = chat.getSnapshot();
      return lines(messages).map(
        (text, at) => `${text}${isWaiting(messages[at]) ? ' (waits)' : ''}`,
      );
    };
    return {
      chat,
      shown,
      shows: (expected: string[]) => vi.waitFor(() => expect(shown()).toEqual(expected)),
      is: (status: string) =>
        // What another process does is only looked at every now and then.
        vi.waitFor(() => expect(chat.getSnapshot().status).toBe(status), { timeout: 4_000 }),
    };
  };
  return {
    ...{ app, network, model, line, openPage },
    answer: (text: string) => gateOf(text).open(),
    /** From now on the requests get to another process with the same store. */
    moveOn: async () => {
      line.server = (await start()).fetch;
    },
  };
}

const isWaiting = (message: ChatMessage | undefined): boolean =>
  message?.role === 'user' && message.isWaiting === true;

/**
 * `First` is being answered, on the page `one`; `two` was opened before that. With two processes all
 * that is asked for after that gets to the other one.
 */
async function openWithTwoPages(
  kind: string,
  { areTwo = false, store }: { readonly areTwo?: boolean; readonly store?: AgentNetworkStore } = {},
) {
  const server = await open(
    kind,
    store ?? (areTwo ? createInMemoryNetworkStore({ durable: true }) : undefined),
  );
  const [one, two] = [server.openPage(), server.openPage()];
  await Promise.all([one.is('ready'), two.is('ready')]);
  await one.chat.send('First');
  await one.shows(['user: First', 'assistant: re: First']);
  if (areTwo) await server.moveOn();
  /**
   * `two` shows that its message waits, and the turn of the other page that is to read it; and the
   * process that has the turn knows of it.
   */
  const secondWaits = async (): Promise<void> => {
    await two.shows(['user: First', 'user: Second (waits)']);
    const places = server.network.getRunPlaces();
    const key = storeKeyOf({ contextId: '42' });
    await vi.waitFor(() => expect(places.steerersIn(key)).toHaveLength(1));
  };
  return { ...server, one, two, secondWaits };
}

const whole = ['user: First', 'assistant: re: First', 'user: Second', 'assistant: re: Second'];

const PROCESSES = [
  ['one process', { areTwo: false }],
  ['two processes', { areTwo: true }],
] as const;

describe.each(
  KINDS.flatMap((kind) => PROCESSES.map(([name, how]) => [kind, name, how] as const)),
)("a chat with whenBusy: 'steer' and %s, in %s", (kind, _name, how) => {
  /** The text of an answer that is not finished stays in the process that has the turn. */
  const elsewhere = (shown: string[]) => (how.areTwo ? shown.slice(0, -1) : shown);

  test('the agent reads the message in the middle of its turn, and answers both', async () => {
    const { one, two, model, answer, openPage, network, secondWaits } = await openWithTwoPages(
      kind,
      how,
    );
    await two.chat.send('Second');
    await secondWaits();
    const three = openPage();
    await three.shows(['user: First', 'user: Second (waits)']);
    expect(two.chat.getSnapshot().status).toBe('running');

    answer('First');
    await one.shows(whole);
    await three.shows(elsewhere(whole));
    await two.shows(elsewhere(whole));
    answer('Second');
    await Promise.all([one, two, three].map((page) => page.is('ready')));

    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.messages.map(({ role }) => role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    // It was one run, and every page shows what one shows that is loaded now.
    const four = openPage();
    await four.is('ready');
    expect(four.shown()).toEqual(whole);
    const { messages } = four.chat.getSnapshot();
    expect(new Set(messages.map(({ runId }) => runId)).size).toBe(1);
    expect(three.chat.getSnapshot().messages).toEqual(messages);
    expect(one.chat.getSnapshot().messages).toEqual(messages);
    await vi.waitFor(async () => {
      expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
      expect(network.getRunRegistry().size()).toBe(0);
    });
  });

  test('stop takes back a message that nobody has read, and ends the turn it was for', async () => {
    const { one, two, answer, model, openPage, secondWaits } = await openWithTwoPages(kind, how);
    await two.chat.send('Second');
    await secondWaits();
    await two.chat.stop();
    await Promise.all([one.is('ready'), two.is('ready')]);
    const said = kind.includes('LoopAgent') ? 're: First (cancelled)' : '(cancelled)';
    const stopped = ['user: First', `assistant: ${said}`];
    expect(two.shown()).toEqual(stopped);
    expect(one.shown()).toEqual(stopped);
    await two.chat.send('Third');
    answer('Third');
    await two.is('ready');
    expect(two.shown()).toEqual([...stopped, 'user: Third', 'assistant: re: Third']);
    expect(model.requests).toHaveLength(2);
    const three = openPage();
    await three.is('ready');
    expect(three.shown()).toEqual(two.shown());
  });

  test('whenever it comes, it is answered once: in that turn, or in the next one', async () => {
    const runs = new Set<number>();
    for (let ticks = 0; ticks < 10; ticks++) {
      const { one, two, answer, model, openPage } = await openWithTwoPages(kind, how);
      const sending = two.chat.send('Second');
      // Another process hears of it within a tenth of a second.
      if (how.areTwo) await new Promise((next) => setTimeout(next, ticks * 30));
      else for (let tick = 0; tick < ticks; tick++) await new Promise((next) => setImmediate(next));
      answer('First');
      answer('Second');
      await sending;
      await Promise.all([one.is('ready'), two.is('ready')]);
      await vi.waitFor(() => expect(two.shown().slice(-2)).toEqual(whole.slice(2)));
      const three = openPage();
      await three.is('ready');
      expect(three.shown()).toEqual(whole);
      expect(model.requests).toHaveLength(2);
      runs.add(new Set(three.chat.getSnapshot().messages.map(({ runId }) => runId)).size);
    }
    expect([...runs].sort()).toEqual([1, 2]);
  });

  test('stop ends the turn that has read the message, also when it was sent with another id', async () => {
    const { one, two, answer, model, secondWaits } = await openWithTwoPages(kind, how);
    await two.chat.send('Second');
    await secondWaits();
    answer('First');
    await two.shows(elsewhere(whole));
    await vi.waitFor(() => expect(model.requests).toHaveLength(2));
    await two.chat.stop();
    await Promise.all([one.is('ready'), two.is('ready')]);
    // Only a `LoopAgent` keeps what the model has said by then.
    const said = kind.includes('LoopAgent') ? 're: Second (cancelled)' : '(cancelled)';
    expect(two.shown().slice(-2)).toEqual(['user: Second', `assistant: ${said}`]);
    expect(model.requests).toHaveLength(2);
  });

  test('a page whose line breaks meanwhile comes back to the turn that has it', async () => {
    const { two, answer, line, secondWaits } = await openWithTwoPages(kind, how);
    await two.chat.send('Second');
    await secondWaits();
    line.down();
    answer('First');
    line.up();
    // What the model has said of its answer by then is not told again.
    await two.shows(whole.slice(0, 3));
    answer('Second');
    await two.is('ready');
    expect(two.shown()).toEqual(whole);
    expect(line.starts()).toHaveLength(2);
  });
});

describe.each(KINDS)("a chat with whenBusy: 'steer' and %s", (kind) => {
  describe('the answer to the message is lost, and a turn has it before the page tries again', () => {
    test.each([
      ['goes on', { isOver: false, isElsewhere: false }],
      ['is over by then', { isOver: true, isElsewhere: false }],
      ['goes on in another process', { isOver: false, isElsewhere: true }],
      ['is over by then in another process', { isOver: true, isElsewhere: true }],
    ])('one that %s', async (_, { isOver, isElsewhere }) => {
      const store = createInMemoryNetworkStore({ durable: isElsewhere });
      const { one, two, answer, line, model, moveOn, network } = await openWithTwoPages(kind, {
        store,
      });
      line.next('POST', async (request, server) => {
        const sent = await answerLost(request, server).catch((error) => error);
        // The other page has its line to the first process.
        if (isElsewhere) await moveOn();
        answer('First');
        if (isOver) answer('Second');
        await vi.waitFor(() => expect(model.requests).toHaveLength(2));
        if (isOver) {
          await vi.waitFor(() => expect(network.getRunRegistry().size()).toBe(0));
        }
        throw sent;
      });
      await two.chat.send('Second');
      expect(two.chat.getSnapshot().error).toBeUndefined();
      answer('Second');
      await Promise.all([one.is('ready'), two.is('ready')]);
      expect(two.shown().slice(-2)).toEqual(whole.slice(2));
      expect(one.shown()).toEqual(whole);
      expect(model.requests).toHaveLength(2);
      expect(line.starts()).toHaveLength(3);
    });
  });
});

test('a LoopAgent answers when what the user wrote meanwhile is in the turn of another process', async () => {
  const store = createInMemoryNetworkStore({ durable: true });
  const [one, other] = [await open('a LoopAgent', store), await open('a LoopAgent', store)];
  const inChat = { contextId: '42' };
  const once = { ...inChat, whenBusy: 'steer', idempotencyKey: 'k' } as const;
  const waitsIn = ({ network }: typeof one) =>
    vi.waitFor(() => {
      const waiting = network.getRunPlaces().steerersIn(storeKeyOf(inChat));
      expect(waiting.map((steerer) => steerer.isFree())).toEqual([true]);
    });
  const run = await one.app.start(UserMessage.make({ text: 'First' }), inChat);
  const waiting = one.app.start(UserMessage.make({ text: 'Second' }), once);
  await waitsIn(one);
  // The same message was sent there, too, and the turn that has it is over.
  const beside = { ...inChat, whenBusy: 'parallel' } as const;
  const theirs = await other.app.start(UserMessage.make({ text: 'Third' }), beside);
  const taken = other.app.start(UserMessage.make({ text: 'Second' }), once);
  await waitsIn(other);
  other.answer('Third');
  other.answer('Second');
  expect(await taken).toMatchObject({ runId: theirs.runId });
  await theirs.outcome();

  one.answer('First');
  expect(await run.outcome()).toMatchObject({ status: 'completed' });
  expect(await waiting).toMatchObject({ runId: theirs.runId, duplicate: true });
  expect(one.model.requests).toHaveLength(1);
  const events = await one.app.history({ ...inChat, runId: run.runId }).run();
  const answers = events.filter(({ name }) => name === AssistantMessage.name);
  expect(answers.map(({ payload }) => (payload as { text: string }).text)).toEqual(['re: First']);
});
