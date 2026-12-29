import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Agent, type AgentContext } from '../agent.js';
import { Tool } from '../tool.js';
import { ToolExecutionError } from '../tool-errors.js';
import { EmitValidationError } from '../validation.js';
import { AgentNetwork, type AgentNetworkSetupOptions, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './event-plane.js';
import { AskFailedError, AskTimeoutError } from './replies.js';
import type { AgentErrorPayload } from './run-lifecycle.js';

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({ result: S.String }));
const Draft = AgentNetworkEvent.of('draft', S.Struct({ n: S.Number }));
const Text = AgentNetworkEvent.of('text', S.Struct({ n: S.Number }));
const Lookup = AgentNetworkEvent.of('lookup', S.Struct({ n: S.Number }));
const Found = AgentNetworkEvent.of('found', S.Struct({ n: S.Number }));
const Note = AgentNetworkEvent.of('note', S.Struct({ n: S.Number }));

type Asks = Pick<
  AgentContext<
    unknown,
    never,
    ReturnType<typeof Draft.make> | ReturnType<typeof Note.make> | ReturnType<typeof Done.make>
  >,
  'ask' | 'emit' | 'signal'
>;

/** Runs `logic` in answer to `go`, and reports what it returns with `done`. */
const editor = (logic: (ctx: Asks) => Promise<string>) =>
  Agent.of('editor')
    .listensTo([Go])
    .emits([Draft, Note, Done])
    .logic(async (ctx) => ctx.emit(Done.make({ result: await logic(ctx) })));

/** Writes the draft of an even number, and fails for the others. */
const writer = Agent.of('writer')
  .listensTo([Draft])
  .emits([Text], { reply: true })
  .logic(async ({ triggerEvent, emit }) => {
    const { n } = triggerEvent.payload;
    if (n % 2 === 1) throw new Error(`no idea for ${n}`);
    emit(Text.make({ n }));
  });

const errorOf = (failing: Promise<unknown>): Promise<unknown> =>
  failing.then(
    () => 'nothing thrown',
    (error: unknown) => error,
  );

/** What the run of `go` publishes, to its end or to `done`. */
async function eventsOf(
  agents: Array<AnyAgent | { produce: () => AnyAgent }>,
  options?: AgentNetworkSetupOptions,
) {
  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
  }, options);
  const app = await network.start();
  const run = await app.start(Go.make({}));
  const events: Envelope[] = [];
  for await (const event of run.events()) {
    events.push(event);
    if (event.name === 'done') break;
  }
  await app.stop();
  expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 0, pendingEvents: 0 });
  return {
    events,
    names: events.map(({ name }) => name),
    result: (events.at(-1)?.payload as { result?: string }).result,
    /** Who failed on which event, as `m4trix:agent.error` reports it. */
    reported: events
      .filter(({ name }) => name === 'm4trix:agent.error')
      .map(({ payload }) => {
        const { agentId, trigger, error } = payload as AgentErrorPayload;
        return `${agentId} on ${trigger}: ${error.message}`;
      }),
    end: events.at(-1)?.payload as { agentId?: string; error?: { kind: string; message: string } },
  };
}

describe('an agent that fails while it handles an ask', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
  });

  test.each([
    'fail',
    'continue',
  ] as const)('rejects the ask with who failed and why; the run goes on (onAgentError: %s)', async (onAgentError) => {
    let error: unknown;
    const { names, reported, result } = await eventsOf(
      [
        editor(async ({ ask }) => {
          error = await errorOf(ask(Draft.make({ n: 1 }), Text));
          return `then ${(await ask(Draft.make({ n: 2 }), Text)).n}`;
        }),
        writer,
      ],
      { onAgentError },
    );

    expect(error).toBeInstanceOf(AskFailedError);
    expect(error).toMatchObject({
      _tag: 'AskFailedError',
      name: 'AskFailedError',
      agentId: 'writer',
      eventName: 'draft',
      trigger: 'draft',
      cause: new Error('no idea for 1'),
      message: 'Agent "writer" failed on "draft": no idea for 1',
    });
    expect(result).toBe('then 2');
    expect(reported).toEqual(['writer on draft: no idea for 1']);
    expect(names).toEqual(['go', 'draft', 'm4trix:agent.error', 'draft', 'text', 'done']);
  });

  test('is reported as caused by the event it failed on, one of several with that name', async () => {
    const { events } = await eventsOf([
      editor(async ({ ask }) => {
        const drafts = [1, 2, 3].map((n) => ask(Draft.make({ n }), Text));
        await Promise.allSettled(drafts);
        return 'done';
      }),
      writer.parallel(3),
    ]);

    const failed = events.filter(
      ({ name, payload }) => name === 'draft' && (payload as { n: number }).n !== 2,
    );
    const causes = events
      .filter(({ name }) => name === 'm4trix:agent.error')
      .map(({ meta }) => meta.causationId);
    expect(causes).toHaveLength(2);
    expect(causes.sort()).toEqual(failed.map(({ meta }) => meta.eventId).sort());
  });

  test('says what was thrown, also when that is no Error', () => {
    const error = new AskFailedError('draft', 'writer', 'out of ideas');
    expect(error.message).toBe('Agent "writer" failed on "draft": out of ideas');
    expect(error.cause).toBe('out of ideas');
    expect(error.trigger).toBe('draft');
  });

  test('a join survives the items that fail', async () => {
    const { result, reported } = await eventsOf([
      editor(async ({ ask }) => {
        const drafts = [0, 1, 2, 3, 4].map((n) => ask(Draft.make({ n }), Text));
        const settled = await Promise.allSettled(drafts);
        return settled
          .map((draft) => (draft.status === 'fulfilled' ? draft.value.n : draft.reason.agentId))
          .join();
      }),
      writer.parallel(5),
    ]);

    expect(result).toBe('0,writer,2,writer,4');
    expect(reported).toEqual(['writer on draft: no idea for 1', 'writer on draft: no idea for 3']);
  });

  test('who does not catch it fails, and the policy of the network applies to that', async () => {
    const agents = [
      editor(async ({ ask }) => String(await ask(Draft.make({ n: 1 }), Text))),
      writer,
    ];
    const failed = await eventsOf(agents);

    expect(failed.reported).toEqual(['writer on draft: no idea for 1']);
    expect(failed.names.at(-1)).toBe('m4trix:run.failed');
    expect(failed.end).toMatchObject({
      agentId: 'editor',
      error: {
        name: 'AskFailedError',
        kind: 'agent-error',
        message: 'Agent "writer" failed on "draft": no idea for 1',
      },
    });

    const watcher = Agent.of('watcher').listensTo([Go]).emits([Done]);
    const goingOn = await eventsOf(
      [
        ...agents,
        watcher.logic(async ({ emit }) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          emit(Done.make({ result: 'the run went on' }));
        }),
      ],
      { onAgentError: 'continue' },
    );
    expect(goingOn.result).toBe('the run went on');
    expect(goingOn.reported).toEqual([
      'writer on draft: no idea for 1',
      'editor on go: Agent "writer" failed on "draft": no idea for 1',
    ]);
  });

  test('also when it fails on an event the request caused', async () => {
    const researcher = Agent.of('researcher')
      .listensTo([Draft])
      .emits([Lookup])
      .logic(async ({ triggerEvent, emit }) => emit(Lookup.make(triggerEvent.payload)));
    const library = Agent.of('library')
      .listensTo([Lookup])
      .emits([Text], { reply: true })
      .logic(async () => {
        throw new Error('closed');
      });
    let error: unknown;
    await eventsOf([
      editor(async ({ ask }) => {
        error = await errorOf(ask(Draft.make({ n: 0 }), Text));
        return '';
      }),
      researcher,
      library,
    ]);

    expect(error).toMatchObject({ agentId: 'library', eventName: 'draft', trigger: 'lookup' });
    expect(String(error)).toBe(
      'AskFailedError: Agent "library" failed on "lookup" (for the request "draft"): closed',
    );
  });

  test('and when what it emits is invalid, or the answer is told by `where`', async () => {
    const careless = Agent.of('careless')
      .listensTo([Draft])
      .emits([Text], { reply: true })
      .logic(async ({ emit }) => {
        try {
          emit(Text.make({ n: 1 }) && ({ name: 'text', payload: { n: 'one' } } as never));
        } catch {
          // Caught, but still a failure of the agent.
        }
      });
    let error: unknown;
    await eventsOf([
      editor(async ({ ask }) => {
        error = await errorOf(ask(Draft.make({ n: 0 }), Text, { where: () => true }));
        return '';
      }),
      careless,
    ]);

    expect(error).toMatchObject({ agentId: 'careless', cause: expect.any(EmitValidationError) });
  });

  test('nested asks: the innermost one first', async () => {
    const tried: string[] = [];
    const nested = (catches: boolean) =>
      Agent.of('writer')
        .listensTo([Draft])
        .emits([Lookup, Text])
        .logic(async ({ triggerEvent, ask, emit }) => {
          const { n } = triggerEvent.payload;
          try {
            await ask(Lookup.make({ n }), Found);
          } catch (error) {
            tried.push(String(error));
            if (!catches) throw error;
          }
          emit(Text.make({ n }));
        });
    const library = Agent.of('library')
      .listensTo([Lookup])
      .emits([Found], { reply: true })
      .logic(async () => {
        throw new Error('closed');
      });

    const caught = await eventsOf([
      editor(async ({ ask }) => `wrote ${(await ask(Draft.make({ n: 3 }), Text)).n} anyway`),
      nested(true),
      library,
    ]);
    expect(caught.result).toBe('wrote 3 anyway');
    expect(tried).toEqual(['AskFailedError: Agent "library" failed on "lookup": closed']);
    expect(caught.reported).toEqual(['library on lookup: closed']);

    let error: unknown;
    const passedOn = await eventsOf([
      editor(async ({ ask }) => {
        error = await errorOf(ask(Draft.make({ n: 3 }), Text));
        return '';
      }),
      nested(false),
      library,
    ]);
    expect(error).toMatchObject({
      agentId: 'writer',
      cause: { agentId: 'library', cause: new Error('closed') },
    });
    expect(passedOn.reported).toEqual([
      'library on lookup: closed',
      'writer on draft: Agent "library" failed on "lookup": closed',
    ]);
  });

  test('a tool that asks gets it too, and fails with it as its cause', async () => {
    const draft = Tool.of({ name: 'draft', description: 'Has a draft written' })
      .input(S.Struct({ n: S.Number }))
      .output(S.Number)
      .emits([Draft])
      .define(async ({ input, ask }) => (await ask(Draft.make(input), Text)).n);
    let error: unknown;
    const { result } = await eventsOf([
      Agent.of('editor')
        .listensTo([Go])
        .emits([Done])
        .tools(draft)
        .logic(async ({ tools, emit }) => {
          const [bound] = tools.toTools();
          error = await errorOf(Promise.resolve(bound?.execute({ n: 1 })));
          emit(Done.make({ result: String(await bound?.execute({ n: 2 })) }));
        }),
      writer,
    ]);

    expect(error).toBeInstanceOf(ToolExecutionError);
    expect((error as ToolExecutionError).cause).toBeInstanceOf(AskFailedError);
    expect(result).toBe('2');
  });

  test('several agents on one request: the first failure or answer decides, once', async () => {
    const second = (name: string, wait: number, fails: boolean) =>
      Agent.of(name)
        .listensTo([Draft])
        .emits([Text], { reply: true })
        .logic(async ({ emit }) => {
          await new Promise((resolve) => setTimeout(resolve, wait));
          if (fails) throw new Error(`${name} failed`);
          emit(Text.make({ n: wait }));
        });
    const asking = editor(async ({ ask, signal }) => {
      const answer = await ask(Draft.make({ n: 1 }), Text).then(
        ({ n }) => `text ${n}`,
        (error: AskFailedError) => error.agentId,
      );
      // Time for the other one, too.
      await new Promise((resolve) => setTimeout(resolve, 30));
      return `${answer}, ${signal.aborted ? 'aborted' : 'going on'}`;
    });

    // A failure is not made up for by a later answer.
    const answeredLater = await eventsOf([asking, second('slow', 10, false), writer]);
    expect(answeredLater.result).toBe('writer, going on');
    // Whoever fails after that is reported, and ends nothing: its asker knows already.
    const failedLater = await eventsOf([asking, second('slow', 10, true), writer]);
    expect(failedLater.result).toBe('writer, going on');
    expect(failedLater.reported).toEqual([
      'writer on draft: no idea for 1',
      'slow on draft: slow failed',
    ]);
    // After an answer there is nobody to tell: the policy of the network decides.
    const answeredFirst = await eventsOf([
      asking,
      second('late', 10, true),
      second('soon', 0, false),
    ]);
    expect(answeredFirst.names.at(-1)).toBe('m4trix:run.failed');
    expect(answeredFirst.end).toMatchObject({ agentId: 'late' });
    expect(answeredFirst.reported).toEqual([]);
  });

  test('a failure after its own reply is no failed ask, but may be one of the ask around it', async () => {
    const hasty = (listensTo: typeof Draft | typeof Lookup, reply: typeof Text | typeof Found) =>
      Agent.of('hasty')
        .listensTo([listensTo])
        .emits([reply], { reply: true })
        .logic(async ({ emit }) => {
          emit(reply.make({ n: 7 }) as never);
          throw new Error('could not clean up');
        });
    const alone = await eventsOf([
      editor(async ({ ask, signal }) => {
        const { n } = await ask(Draft.make({ n: 1 }), Text);
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
        return String(n);
      }),
      hasty(Draft, Text),
    ]);
    expect(alone.end).toMatchObject({ agentId: 'hasty', error: { message: 'could not clean up' } });

    const middle = Agent.of('middle')
      .listensTo([Draft])
      .emits([Lookup, Text])
      .logic(async ({ ask, signal }) => {
        await ask(Lookup.make({ n: 1 }), Found);
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
      });
    const within = await eventsOf([
      editor(async ({ ask }) => String(await errorOf(ask(Draft.make({ n: 1 }), Text)))),
      middle,
      hasty(Lookup, Found),
    ]);
    expect(within.result).toBe(
      'AskFailedError: Agent "hasty" failed on "lookup" (for the request "draft"): could not clean up',
    );
  });

  test('after the ask timed out, a failure is only reported', async () => {
    const late = Agent.of('late')
      .listensTo([Draft])
      .emits([Text], { reply: true })
      .logic(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error('too late');
      });
    let error: unknown;
    const { result, reported } = await eventsOf([
      editor(async ({ ask }) => {
        error = await errorOf(ask(Draft.make({ n: 1 }), Text, { timeout: 1 }));
        await new Promise((resolve) => setTimeout(resolve, 40));
        return 'going on';
      }),
      late,
    ]);

    expect(error).toBeInstanceOf(AskTimeoutError);
    expect(result).toBe('going on');
    expect(reported).toEqual(['late on draft: too late']);
  });

  test('an ask nobody waits for: reported, nothing unhandled, not at the end of the run either', async () => {
    const { result, reported } = await eventsOf([
      editor(async ({ ask }) => {
        void ask(Draft.make({ n: 1 }), Text);
        void ask(Draft.make({ n: 2 }), Found);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'done without';
      }),
      writer,
    ]);

    expect(result).toBe('done without');
    expect(reported).toEqual(['writer on draft: no idea for 1']);
  });

  test('ctx.fail(), an exceeded limit and a failure without an ask end the run as ever', async () => {
    const given = (logic: Parameters<typeof writer.logic>[0]) => writer.logic(logic);
    const asking = editor(async ({ ask }) =>
      String(await errorOf(ask(Draft.make({ n: 1 }), Text))),
    );

    const failing = await eventsOf([
      asking,
      given(async ({ fail }) => fail(new Error('stop all'))),
    ]);
    expect(failing.end).toMatchObject({ agentId: 'writer', error: { message: 'stop all' } });

    const spending = await eventsOf(
      [asking, given(async ({ reportUsage }) => reportUsage({ inputTokens: 11 }))],
      { maxTokens: 10 },
    );
    expect(spending.end).toMatchObject({ error: { kind: 'limit-exceeded', limit: 'tokens' } });

    const telling = editor(async ({ emit, signal }) => {
      emit(Draft.make({ n: 1 }));
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      return '';
    });
    expect((await eventsOf([telling, writer])).end).toMatchObject({
      agentId: 'writer',
      error: { message: 'no idea for 1' },
    });
  });
});
