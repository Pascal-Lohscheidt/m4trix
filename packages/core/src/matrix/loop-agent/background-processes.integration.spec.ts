/** Sub-agents in the background when several processes have one store. */
import { Schema as S } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { eventually } from '../agent-network/fake-clock.spec-helper.js';
import {
  key,
  MINUTE,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from '../agent-network/processes.spec-helper.js';
import type { RunHandle } from '../agent-network/run-options.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import {
  breakableConnection,
  connectionTo,
} from '../agent-network/stores/connection.spec-helper.js';
import type { ChatToolPart } from '../chat/chat-message.js';
import { chatMessages } from '../chat/chat-messages.js';
import { Conversation } from '../chat/conversation.js';
import { AssistantMessage, TaskFinished, UserMessage } from '../chat/events.js';
import { gate } from '../chat/support-chat.spec-helper.js';
import type { ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import type { LoopAgentHooks } from './options.js';
import { notesIn, strictModel } from './strict-model.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';

useFakeProcesses();

const { contextId } = key;
const says = (text: string) => UserMessage.make({ text });
const outcomeOf = (run: RunHandle) => soon(run.outcome());

type Script = (request: ModelRequest) => ScriptedTurn;
const lookUp = Tool.of({ name: 'look_up', description: 'Looks up' })
  .input(S.Struct({}))
  .output(S.String)
  .define(async () => 'a page');

/** A process with the whole chat: a support agent that hands out `research`, which works on its own. */
async function open(
  store: AgentNetworkStore,
  {
    says: script,
    digs,
    recovery,
    ...hooks
  }: { says: Script; digs: Script; recovery?: false } & LoopAgentHooks,
) {
  const model = strictModel(script);
  const research = subAgentTool('research', {
    description: 'Looks into a question',
    model: strictModel(digs),
    tools: [lookUp],
    background: true,
  });
  const support = LoopAgent.of('support', { model, retry: false, tools: [research], ...hooks });
  const logger = { warn: vi.fn(), error: vi.fn() };
  const app = await LoopAgent.network(support, { store, name: 'support', logger }).start({
    recovery,
  });
  stopAfterwards(app);
  return {
    app,
    model,
    logger,
    send: (text: string) => app.start(says(text), { contextId }),
    /** What the model was told of tasks with its last request. */
    notes: () => notesIn(model.requests[model.requests.length - 1]?.messages ?? []),
    /** The call as a page shows it that is loaded now. */
    call: async () =>
      chatMessages(await app.fold(Conversation, { contextId }))
        .flatMap(({ parts }) => [...parts])
        .find((part): part is ChatToolPart => part.type === 'tool-call'),
  };
}

const toldIn = async (store: AgentNetworkStore) =>
  (await store.readContext(key, { names: [TaskFinished.name] })).events.map(
    ({ payload }) => payload as ReturnType<typeof TaskFinished.make>['payload'],
  );

/** Has the task begun with the first message, and says `Noted.` to all that follows. */
const begins = (task: string): Script => {
  const left: ScriptedTurn[] = [
    { toolCalls: [{ toolName: 'research', input: { task } }] },
    'It is on its way.',
  ];
  return () => left.shift() ?? 'Noted.';
};
const notes: Script = () => 'Noted.';
const never: Script = () => ({ waitFor: new Promise(() => {}) });

const answer = 'Whales are mammals.';
const wholeAnswer = [{ task: 'Whales?', result: answer }];

/** Holds up who tells of a task, for as long as the test wants. */
const heldUp = () => {
  const goOn = gate();
  const runIds: string[] = [];
  const afterTool: LoopAgentHooks['afterTool'] = async ({ toolName }, _, { runId }) => {
    if (toolName !== 'research') return;
    runIds.push(runId);
    await goOn.opened;
  };
  return { afterTool, goOn: goOn.open, runId: () => eventually(() => first(runIds)) };
};
const first = <T>([one]: readonly T[]): T => {
  if (one === undefined) throw new Error('there is none yet');
  return one;
};

describe('a task that is over, which its own process did not get to tell of', () => {
  test('is told of by another one, with the whole answer', async () => {
    const { store } = sharedStore();
    const hook = heldUp();
    const its = await open(store, { says: begins('Whales?'), digs: () => answer, ...hook });
    const asked = vi.fn();
    const other = await open(store, {
      says: notes,
      digs: never,
      afterTool: ({ input }, { output }) => void asked(input, output),
    });
    await outcomeOf(await its.send('What about whales?'));
    expect(await soon(its.app.cancel(await hook.runId()))).toBe(true);
    expect(await toldIn(store)).toEqual([]);

    await outcomeOf(await other.send('And?'));
    expect(other.notes()).toEqual(wholeAnswer);
    expect(await toldIn(store)).toMatchObject([{ toolName: 'research', output: answer }]);
    // As if this process had begun it.
    expect(asked).toHaveBeenCalledWith({ task: 'Whales?' }, answer);
    expect(await other.call()).toMatchObject({ background: 'done', output: answer });

    // Everybody knows it by now.
    await outcomeOf(await its.send('Thanks'));
    expect(its.notes()).toEqual(wholeAnswer);
    expect(await toldIn(store)).toHaveLength(1);
  });

  test('is told of once when that one was only away', async () => {
    const shared = sharedStore();
    const { store, cut, mend } = breakableConnection(shared.store);
    const hook = heldUp();
    const its = await open(store, { says: begins('Whales?'), digs: () => answer, ...hook });
    const other = await open(shared.store, { says: notes, digs: never });
    await outcomeOf(await its.send('What about whales?'));
    await hook.runId();
    cut();
    await vi.advanceTimersByTimeAsync(MINUTE);

    await outcomeOf(await other.send('And?'));
    expect(other.notes()).toEqual(wholeAnswer);
    mend();
    hook.goOn();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await toldIn(shared.store)).toMatchObject([{ output: answer }]);
    expect(its.model.requests).toHaveLength(2);
    await outcomeOf(await its.send('Thanks'));
    expect(await toldIn(shared.store)).toHaveLength(1);
    expect(its.notes()).toEqual(wholeAnswer);
  });

  test('is told of later when the store does not say now what came of it', async () => {
    const shared = sharedStore();
    const hook = heldUp();
    const its = await open(shared.store, { says: begins('Whales?'), digs: () => answer, ...hook });
    let isDown = true;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call === 'readRun' && isDown) throw new Error('the connection broke');
      return goOn();
    });
    const other = await open(store, { says: notes, digs: never });
    await outcomeOf(await its.send('What about whales?'));
    await soon(its.app.cancel(await hook.runId()));

    expect((await outcomeOf(await other.send('And?'))).status).toBe('failed');
    expect(await toldIn(store)).toEqual([]);
    isDown = false;
    await outcomeOf(await other.send('And now?'));
    expect(other.notes()).toEqual(wholeAnswer);
    expect(await toldIn(store)).toHaveLength(1);
  });

  test('is told of without its answer when nobody has that any more', async () => {
    const { store } = sharedStore();
    const hook = heldUp();
    const its = await open(store, { says: begins('Whales?'), digs: () => answer, ...hook });
    const other = await open(store, { says: notes, digs: never });
    await outcomeOf(await its.send('What about whales?'));
    await soon(its.app.cancel(await hook.runId()));
    const { events } = await store.readContext(key, { names: ['m4trix:child.started'] });
    const { contextId } = first(events).payload as { contextId: string };
    await store.deleteContext?.({ ...key, contextId });

    await outcomeOf(await other.send('And?'));
    const output = 'It is done, but its answer is not there any more.';
    expect(await toldIn(store)).toMatchObject([{ isError: true, output }]);
    expect(other.notes()).toEqual([{ task: 'Whales?', error: output }]);
  });
});

/** Never comes to the end of what it says: the turn is at work as well. */
const andGoesOn =
  (says: Script): Script =>
  (request) => {
    const turn = says(request);
    return typeof turn === 'string' ? { text: turn, waitFor: new Promise(() => {}) } : turn;
  };

test('a task that was at work when its process was gone has failed where nobody carries runs on, and the chat says so', async () => {
  const shared = sharedStore();
  const { store, cut } = breakableConnection(shared.store);
  const steps: ScriptedTurn[] = [
    { text: 'Looking.', toolCalls: [{ toolName: 'look_up', input: {} }] },
    { waitFor: new Promise(() => {}) },
  ];
  const isAtWork = gate();
  const recovery = false;
  const its = await open(store, {
    recovery,
    says: andGoesOn(begins('Whales?')),
    digs: () => {
      if (steps.length === 1) isAtWork.open();
      return steps.shift() as ScriptedTurn;
    },
  });
  const other = await open(shared.store, { says: notes, digs: never, recovery });
  await its.send('What about whales?');
  await soon(isAtWork.opened);
  expect(await other.call()).toMatchObject({ background: 'running' });
  cut();
  await vi.advanceTimersByTimeAsync(MINUTE);

  await outcomeOf(await other.send('And?'));
  await eventually(async () => expect(await toldIn(shared.store)).toHaveLength(1));
  // What it had said is in its conversation.
  const output = 'It stopped because of an error; this is what it had: Looking.';
  expect(await toldIn(shared.store)).toMatchObject([{ isError: true, output }]);
  expect(await other.call()).toMatchObject({ background: 'failed', output });
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(other.notes()).toEqual([{ task: 'Whales?', error: output }]);
  expect(await toldIn(shared.store)).toHaveLength(1);
});

describe('a store without a record of runs, whose process is gone with a task at work', () => {
  /** A chat of a process that is gone by now, with one who comes after it. */
  const afterwards = async (
    go: (its: Awaited<ReturnType<typeof open>>, cut: () => void) => Promise<unknown>,
    digs: Script,
  ) => {
    const { store: events } = sharedStore();
    const { runs: _, ...withoutRuns } = events;
    const { store, cut } = breakableConnection(withoutRuns);
    const its = await open(store, { says: begins('Whales?'), digs });
    await outcomeOf(await its.send('What about whales?'));
    await vi.advanceTimersByTimeAsync(1_000);
    await soon(go(its, cut));
    const other = await open(withoutRuns, { says: notes, digs: never });
    expect(await other.call()).toMatchObject({ background: 'running' });
    return { other, store: withoutRuns, its };
  };
  const looksFirst = (): Script => {
    const steps: ScriptedTurn[] = [
      { text: 'Looking.', toolCalls: [{ toolName: 'look_up', input: {} }] },
    ];
    return () => steps.shift() ?? { waitFor: new Promise(() => {}) };
  };

  test('is told of it with the next message, when the app was stopped', async () => {
    const { other, store } = await afterwards(({ app }) => app.stop(), looksFirst());
    await outcomeOf(await other.send('And?'));
    const output = 'It stopped because it was cancelled; this is what it had: Looking.';
    expect(other.notes()).toEqual([{ task: 'Whales?', error: output }]);
    expect(await other.call()).toMatchObject({ background: 'failed', output });
    await outcomeOf(await other.send('Thanks'));
    expect(await toldIn(store)).toHaveLength(1);
  });

  test('is told of it when it crashed, too', async () => {
    const { other, store } = await afterwards(async (_, cut) => cut(), looksFirst());
    await outcomeOf(await other.send('And?'));
    const output = 'It stopped because of an error; this is what it had: Looking.';
    expect(other.notes()).toEqual([{ task: 'Whales?', error: output }]);
    expect(await other.call()).toMatchObject({ background: 'failed', output });
    await outcomeOf(await other.send('Thanks'));
    expect(await toldIn(store)).toHaveLength(1);
  });

  test('hears nothing of one that is still at work here', async () => {
    const { runs: _, ...store } = sharedStore().store;
    const done = gate();
    const digs: Script = () => ({ text: answer, waitFor: done.opened });
    const its = await open(store, { says: begins('Whales?'), digs });
    await outcomeOf(await its.send('What about whales?'));
    await outcomeOf(await its.send('And?'));
    expect(await toldIn(store)).toEqual([]);
    done.open();
    await eventually(async () => expect(await toldIn(store)).toHaveLength(1));
    expect(await its.call()).toMatchObject({ background: 'done', output: answer });
  });
});

test('a task whose answer was stored is done, also where nobody could say so before its process was gone', async () => {
  const shared = sharedStore();
  const { store, cut } = breakableConnection(shared.store);
  const recovery = false;
  const later = gate();
  const its = await open(
    connectionTo(store, async (call, goOn, [of, event]) => {
      const done = await goOn();
      const isOfTask = call === 'append' && (of as typeof key).contextId !== contextId;
      if (isOfTask && (event as { name: string }).name === AssistantMessage.name) cut();
      return done;
    }),
    {
      recovery,
      says: andGoesOn(begins('Whales?')),
      digs: () => ({ text: answer, waitFor: later.opened }),
    },
  );
  await its.send('What about whales?');
  await vi.advanceTimersByTimeAsync(1_000);
  later.open();
  await vi.advanceTimersByTimeAsync(3 * MINUTE);

  const other = await open(shared.store, { says: notes, digs: never, recovery });
  await outcomeOf(await other.send('And?'));
  await eventually(async () => expect(await toldIn(shared.store)).toHaveLength(1));
  expect(await other.call()).toMatchObject({ background: 'done', output: answer });
});
