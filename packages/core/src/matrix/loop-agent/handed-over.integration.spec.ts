/**
 * A call of a tool that is at work when the app stops: it may come to its end there, and the next
 * process goes on with its result.
 */
import { Schema as S } from 'effect';
import type * as Duration from 'effect/Duration';
import { describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { timeOf, untilAborted } from '../agent-network/handover.spec-helper.js';
import { createDoor, soon, useFakeProcesses } from '../agent-network/processes.spec-helper.js';
import { deployment, SECOND } from '../agent-network/recovery.spec-helper.js';
import { onEachWrite } from '../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { toolCallsOf } from '../chat/conversation.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { Tool, type ToolExecutionContext } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { models, until } from './mortal-chat.spec-helper.js';
import type { LoopAgentOptions } from './options.js';
import { nobodyKnows } from './tool-results.js';

useFakeProcesses();

const UNKNOWN = nobodyKnows().output;
const chat = { contextId: 'chat' };
const Note = AgentNetworkEvent.of('note', S.Struct({ text: S.String }));
const Progress = AgentNetworkEvent.of('progress', S.Struct({}), { transient: true });
const Read = AgentNetworkEvent.of('read', S.Struct({ text: S.String }));

type Work = (
  context: ToolExecutionContext<object, object, typeof Note | typeof Progress>,
) => Promise<string>;

const usual = Tool.of({ name: 'work', description: 'Works' })
  .input(S.Struct({ nr: S.Number }))
  .output(S.String)
  .emits([Note, Progress]);
const kinds = {
  usual,
  'rerunAfterCrash(false)': usual.rerunAfterCrash(false),
  'needsApproval()': usual.needsApproval(),
};
type Kind = keyof typeof kinds;

const seconds = (count: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, count * SECOND));

type Options = { readonly kind?: Kind; readonly lease?: Duration.Input } & Pick<
  LoopAgentOptions,
  'afterTool'
>;

/**
 * A chat whose model calls a tool once for each of `works`, which is what the calls do in the process
 * `old`. In any other one they say at once that they were done there.
 */
async function chatWith(
  works: readonly Work[],
  { kind = 'usual', lease = '30 seconds', ...options }: Options = {},
  servers = deployment(),
) {
  const calls = works.map((_, nr) => ({ toolName: 'work', input: { nr } }));
  const answers = models((_, step) => (step === 0 ? { toolCalls: calls } : 'It is over.'));
  /** The calls that a tool has begun with, and where. */
  const begun: string[] = [];
  const start = (
    by: string,
    workOf = (_: number): Work =>
      async () =>
        `done by ${by}`,
  ) =>
    servers.start(
      (setup) => {
        const work = kinds[kind].define(async (context) => {
          begun.push(`${context.input.nr} by ${by}`);
          return workOf(context.input.nr)(context);
        });
        const agent = LoopAgent.of('support', { ...options, model: answers.make(), tools: [work] });
        // Nobody answers the notes that it is asked about.
        const reader = Agent.of('reader')
          .listensTo([Note])
          .emits([Read])
          .logic(() => {});
        return AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
          registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
          registerAgent(reader).subscribe(mainChannel).publishTo(mainChannel);
          endsOn(AssistantMessage);
          endsOn(ApprovalRequested);
        }, setup);
      },
      { lease },
    );
  const isOver = (runId: string) => async () =>
    expect(await servers.record(runId, 'chat')).toMatchObject({ open: false });
  /** What the conversation has of an event. */
  const of = async <P>(event: { readonly name: string; make(payload: never): { payload: P } }) =>
    (await servers.events('chat')).flatMap(({ name, payload }) =>
      name === event.name ? [payload as P] : [],
    );

  const old = await start('old', (nr) => works[nr] as Work);
  let runId = 'message';
  await soon(old.app.start(UserMessage.make({ text: 'Hi' }), { ...chat, runId }));
  if (kind === 'needsApproval()') {
    await soon(until(isOver(runId)));
    const [asked] = await of(ApprovalRequested);
    for (const { toolCallId } of asked?.calls ?? []) {
      await soon(until(isOver(runId)));
      runId = `decision about ${toolCallId}`;
      const decision = ApprovalDecided.make({ toolCallId, approved: true });
      await soon(old.app.start(decision, { ...chat, runId }));
    }
  }
  return {
    begun,
    start,
    old,
    /** Resolves with what the calls came to, in their order, once the turn is over. */
    outputs: async (): Promise<unknown[]> => {
      await soon(until(isOver(runId)));
      expect(answers.refused()).toEqual([]);
      expect(await of(ToolStarted)).toHaveLength(works.length);
      const [step] = await of(AssistantStep);
      const finished = await of(ToolFinished);
      expect(finished).toHaveLength(works.length);
      return toolCallsOf(step?.message as ModelAssistantMessage).map(
        ({ toolCallId }) => finished.find((one) => one.toolCallId === toolCallId)?.output,
      );
    },
  };
}

/** The same, whose app stops while all calls are at work, and has the process `new` go on. */
async function deployed(
  works: readonly Work[],
  options?: Options,
  workOfNew?: (nr: number) => Work,
) {
  const { begun, start, old, outputs } = await chatWith(works, options);
  await soon(until(() => expect(begun).toHaveLength(works.length)));
  const next = await start('new', workOfNew);
  const took = await timeOf(() => old.app.stop());
  const played = { took, begun, outputs: await outputs() };
  for (const { error } of [old, next]) expect(error).not.toHaveBeenCalled();
  return played;
}

describe.each(Object.keys(kinds) as Kind[])('a call of a tool, %s, that is at work', (kind) => {
  test('comes to its end, and does not run again', async () => {
    const work: Work = async ({ emit }) => {
      await seconds(3);
      // Nobody hears that any more, and nobody will miss it.
      emit(Progress.make({}));
      return 'done by old';
    };
    const played = await deployed([work], { kind });
    expect(played.begun).toEqual(['0 by old']);
    expect(played.outputs).toEqual(['done by old']);
    expect(played.took).toBeGreaterThan(2 * SECOND);
    expect(played.took).toBeLessThan(4 * SECOND);
  });

  test('finishes the step that it has begun, and begins no other', async () => {
    const taken: string[] = [];
    const steps =
      (by: string): Work =>
      async ({ once }) => {
        const step = (name: string, count: number): Promise<string> =>
          once(name, async () => {
            await seconds(count);
            taken.push(`${name} by ${by}`);
            return name;
          });
        return `${await step('paid', 2)} and ${await step('mailed', 0)}`;
      };
    const played = await deployed([steps('old')], { kind }, () => steps('new'));
    // As after a crash: when it may not run again, nobody knows how far it came.
    const [mailed, output] =
      kind === 'usual' ? [['mailed by new'], 'paid and mailed'] : [[], UNKNOWN];
    expect(taken).toEqual(['paid by old', ...mailed]);
    expect(played.outputs).toEqual([output]);
    expect(played.took).toBeLessThan(3 * SECOND);
  });

  test('is waited for no longer than it takes to go on without it', async () => {
    const again = kind === 'usual' ? ['0 by new'] : [];
    const output = kind === 'usual' ? 'done by new' : UNKNOWN;
    const stopped = await deployed([untilAborted], { kind });
    expect(stopped.took).toBeLessThan(SECOND);
    expect(stopped.begun).toEqual(['0 by old', ...again]);
    expect(stopped.outputs).toEqual([output]);

    const pay = vi.fn(async () => {});
    const late: Work = async ({ once }) => {
      await seconds(8);
      // The next process has the call by then.
      await once('pay', pay);
      return 'too late';
    };
    const endless = await deployed([late], { kind });
    await soon(seconds(5));
    expect(pay).not.toHaveBeenCalled();
    expect(endless.took).toBeGreaterThanOrEqual(5 * SECOND);
    expect(endless.took).toBeLessThan(6 * SECOND);
    expect(endless.begun).toEqual(['0 by old', ...again]);
    expect(endless.outputs).toEqual([output]);
  });
});

describe('a step of a tool', () => {
  /** Takes one second, `after` some others. */
  const pay =
    (paid: string[], by: string, after: number): Work =>
    async ({ once }) => {
      await seconds(after);
      await once('pay', async () => {
        await seconds(1);
        paid.push(by);
      });
      return `done by ${by}`;
    };

  test.each([
    1, 2.5, 3.9, 4.3, 4.6, 4.9, 5.5,
  ])('is taken once when it comes %s seconds after the stop', async (after) => {
    const paid: string[] = [];
    const played = await deployed([pay(paid, 'old', after)], {}, () => pay(paid, 'new', 0));
    await soon(seconds(10));
    expect(paid).toEqual(['new']);
    expect(played.outputs).toEqual(['done by new']);
  });

  test('that has begun is finished before others have the run, however short the lease', async () => {
    const paid: string[] = [];
    const work: Work = async ({ once }) => {
      await once('pay', async () => {
        await seconds(4);
        paid.push('old');
      });
      return 'done by old';
    };
    const played = await deployed([work], { lease: SECOND }, () => pay(paid, 'new', 0));
    expect(paid).toEqual(['old']);
    expect(played.outputs).toEqual(['done by old']);
  });
});

/** What a tool returns that takes whatever stops it for an answer. */
const unless = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'done by old',
    () => 'it did not work',
  );
const note = Note.make({ text: 'Look' });

test.each<[string, Work]>([
  ['an answer to its question', ({ ask }) => unless(ask(note, Read))],
  ['a run of its own', ({ run }) => unless(run(note, { until: Read, contextId: 'other' }))],
  [
    'another question, which it asks only then',
    async ({ ask, signal }) => {
      await untilAborted({ signal }).catch(() => {});
      return unless(ask(note, Read));
    },
  ],
  [
    'a run that it wants to begin only then',
    async ({ run, signal }) => {
      await untilAborted({ signal }).catch(() => {});
      return unless(run(note, { until: Read, contextId: 'other' }));
    },
  ],
  [
    'a run that it does not wait for',
    async ({ start, signal }) => {
      await untilAborted({ signal }).catch(() => {});
      return unless(start(note, { contextId: 'other' }));
    },
  ],
  [
    'a step that it wants to take only then',
    async ({ once, signal }) => {
      await untilAborted({ signal }).catch(() => {});
      return unless(once('pay', async () => 'paid'));
    },
  ],
  [
    'an event that it emits only then',
    async ({ emit, signal }) => {
      await untilAborted({ signal }).catch(() => {});
      emit(note);
      return 'done by old';
    },
  ],
])('a call runs again when the stop has kept from it %s', async (_, work) => {
  const done: Work = async () => {
    await seconds(1);
    return 'done by old';
  };
  const played = await deployed([work, done]);
  expect(played.begun).toEqual(['0 by old', '1 by old', '0 by new']);
  expect(played.took).toBeLessThan(2 * SECOND);
  // What becomes of one call says nothing about the others.
  expect(played.outputs).toEqual(['done by new', 'done by old']);
});

test('a hook has seen the result where the tool was at work, and is not asked again', async () => {
  const afterTool = vi.fn((_: unknown, { output }: { readonly output: unknown }) => ({
    output: `<${output}>`,
  }));
  const work: Work = async () => {
    await seconds(1);
    return 'done by old';
  };
  const { outputs } = await deployed([work], { afterTool });
  expect(outputs).toEqual(['<done by old>']);
  expect(afterTool).toHaveBeenCalledOnce();
});

describe.each<Kind>([
  'rerunAfterCrash(false)',
  'needsApproval()',
])('a call of a tool, %s, that waits for the store to know of it', (kind) => {
  /** Stops the app then. */
  const stopped = async () => {
    const [isAsked, isThere] = [createDoor(), createDoor()];
    const store = onEachWrite(
      createInMemoryNetworkStore({ durable: true }),
      async ({ name }, goOn) => {
        if (name === ToolStarted.name) {
          isAsked.open();
          await isThere.opened;
        }
        return goOn();
      },
    );
    const played = await chatWith([async () => 'done by old'], { kind }, deployment(store));
    await soon(isAsked.opened);
    const stopping = played.old.app.stop();
    await soon(seconds(1));
    isThere.open();
    await soon(stopping);
    expect(played.begun).toEqual([]);
    return played;
  };

  test('begins in the next process', async () => {
    const { start, begun, outputs } = await stopped();
    await start('new');
    expect(await outputs()).toEqual(['done by new']);
    expect(begun).toEqual(['0 by new']);
  });

  test('begins once, also when the next process dies of it', async () => {
    const { start, begun, outputs } = await stopped();
    const dying = await start('new', () => untilAborted);
    await soon(until(() => expect(begun).toHaveLength(1)));
    dying.kill();
    await start('another');
    expect(await outputs()).toEqual([UNKNOWN]);
    expect(begun).toEqual(['0 by new']);
  });
});
